import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { MemberRole, MemberWithUser, ServerWithRole } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Avatar, Button, Dialog } from "@/components/ui/index.js";
import { SettingsError, SettingsSection } from "./SettingsSection.js";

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
 * Everyone on the server with their role as text. What you may do to someone (Promote or Demote,
 * Remove) shows on the row you point at or tab to, the way channel rows show their gear, instead
 * of buttons on every row. The owner can remove anyone else; admins can remove members.
 */
export function ServerMembersTab({ server }: { server: ServerWithRole }) {
  const selfId = useAuthStore((s) => s.user?.id);
  const members = useChatStore(useShallow((s) => s.members.filter((m) => m.serverId === server.id)));
  const sorted = [...members].sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
  const isAdmin = server.role === "owner" || server.role === "admin";
  const canRemove = (m: MemberWithUser) => m.userId !== selfId && (server.role === "owner" || (server.role === "admin" && m.role === "member"));
  const [removing, setRemoving] = useState<MemberWithUser | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function closeRemove() {
    setRemoving(null);
    setError("");
  }

  async function remove() {
    if (!removing) return;
    setBusy(true);
    setError("");
    try {
      await api.removeMember(server.id, removing.userId);
      // Everyone's list, this one included, drops them when the server says they left.
      closeRemove();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't remove them");
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsSection label={`${members.length} ${members.length === 1 ? "member" : "members"}`}>
      {sorted.map((m) => (
        <div key={m.userId} className="settings-row member-row">
          <div className="member-row-who">
            <Avatar name={m.username} src={m.image} size={32} decorative />
            <span className="settings-row-label">{m.username}{m.userId === selfId && <span className="member-row-you"> (you)</span>}</span>
          </div>
          <div className="member-row-end">
            {isAdmin && m.role !== "owner" && m.userId !== selfId && (
              <Button size="sm" className="member-row-action" onClick={() => toggleAdmin(m.userId, m.role)}>
                {m.role === "admin" ? "Demote" : "Promote"}
              </Button>
            )}
            {canRemove(m) && (
              <Button size="sm" variant="danger" className="member-row-action" onClick={() => setRemoving(m)}>
                Remove
              </Button>
            )}
            <span className="member-row-role">{ROLE_LABELS[m.role]}</span>
          </div>
        </div>
      ))}
      <p className="settings-footnote">
        The owner can demote any admin and remove anyone. Admins can promote and remove members, and can demote an admin within 72 hours of that admin&rsquo;s promotion.
      </p>

      <Dialog
        open={!!removing}
        onClose={closeRemove}
        size="sm"
        title={removing ? `Remove ${removing.username}` : undefined}
        description="They leave the server and any room they're in at once. There are no invites, so they can't rejoin."
        footer={(
          <>
            <Button variant="ghost" onClick={closeRemove}>Cancel</Button>
            <Button variant="danger" onClick={remove} loading={busy}>Remove</Button>
          </>
        )}
      >
        {error ? <SettingsError>{error}</SettingsError> : null}
      </Dialog>
    </SettingsSection>
  );
}
