import { useShallow } from "zustand/react/shallow";
import type { MemberRole, ServerWithRole } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { SettingsCard, SettingsRow } from "./SettingsCard.js";

const ROLE_ORDER: Record<MemberRole, number> = { owner: 0, admin: 1, member: 2 };

async function toggleAdmin(userId: string, role: MemberRole) {
  try {
    await api.updateMemberRole(userId, role === "admin" ? "member" : "admin");
  } catch (err) {
    alert(err instanceof Error ? err.message : "Failed to update role");
  }
}

export function ServerMembersTab({ server }: { server: ServerWithRole }) {
  const selfId = useAuthStore((s) => s.user?.id);
  const members = useChatStore(useShallow((s) => s.members.filter((m) => m.serverId === server.id)));
  const sorted = [...members].sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);

  return (
    <SettingsCard
      title="Members"
      description="Owner can demote any admin. Admins can promote members and demote admins within 72h of their promotion."
    >
      {sorted.map((m) => (
        <SettingsRow key={m.userId} label={m.username} description={m.role}>
          {m.role !== "owner" && m.userId !== selfId && (
            <button className="btn-small" onClick={() => toggleAdmin(m.userId, m.role)}>
              {m.role === "admin" ? "Demote" : "Promote"}
            </button>
          )}
        </SettingsRow>
      ))}
    </SettingsCard>
  );
}
