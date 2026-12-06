import { useShallow } from "zustand/react/shallow";
import type { MemberRole, ServerWithRole } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Avatar, Button } from "@/components/ui/index.js";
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
 * Everyone on the server with their role as text. Promote or Demote shows on the row you point at
 * or tab to, the way channel rows show their gear, instead of a button on every row.
 */
export function ServerMembersTab({ server }: { server: ServerWithRole }) {
  const selfId = useAuthStore((s) => s.user?.id);
  const members = useChatStore(useShallow((s) => s.members.filter((m) => m.serverId === server.id)));
  const sorted = [...members].sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);

  return (
    <SettingsSection label={`${members.length} ${members.length === 1 ? "member" : "members"}`}>
      {sorted.map((m) => (
        <div key={m.userId} className="settings-row member-row">
          <div className="member-row-who">
            <Avatar name={m.username} src={m.image} size={32} decorative />
            <span className="settings-row-label">{m.username}{m.userId === selfId && <span className="member-row-you"> (you)</span>}</span>
          </div>
          <div className="member-row-end">
            {m.role !== "owner" && m.userId !== selfId && (
              <Button size="sm" className="member-row-action" onClick={() => toggleAdmin(m.userId, m.role)}>
                {m.role === "admin" ? "Demote" : "Promote"}
              </Button>
            )}
            <span className="member-row-role">{ROLE_LABELS[m.role]}</span>
          </div>
        </div>
      ))}
      <p className="settings-footnote">
        The owner can demote any admin. Admins can promote members, and can demote an admin within 72 hours of that admin&rsquo;s promotion.
      </p>
    </SettingsSection>
  );
}
