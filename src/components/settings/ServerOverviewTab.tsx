import { useState } from "react";
import type { ServerWithRole } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useUIStore } from "@/stores/ui.js";
import { SettingsCard, SettingsRow } from "./SettingsCard.js";

export function ServerOverviewTab({ server }: { server: ServerWithRole }) {
  const username = useAuthStore((s) => s.user?.username);
  const isOwner = server.role === "owner";
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState("");

  async function saveName() {
    const name = nameDraft?.trim();
    if (!name) return;
    setSaving(true);
    try {
      await useChatStore.getState().updateServer(server.id, name);
      setNameDraft(null);
    } catch {
      // The rename form stays open so the user can retry.
    } finally {
      setSaving(false);
    }
  }

  async function leave() {
    setLeaving(true);
    try {
      await useChatStore.getState().leaveServer(server.id);
      useUIStore.getState().closeSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to leave server");
      setLeaving(false);
    }
  }

  return (
    <>
      {error && <div className="auth-error">{error}</div>}

      <SettingsCard title="Server Management">
        <SettingsRow label="Server Name" description={server.name}>
          {isOwner && nameDraft === null && (
            <button className="btn-small" onClick={() => setNameDraft(server.name)}>Rename</button>
          )}
        </SettingsRow>
        {nameDraft !== null && (
          <div className="settings-row settings-row-form">
            <input
              type="text"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveName();
                if (e.key === "Escape") setNameDraft(null);
              }}
              autoFocus
            />
            <button className="btn-small btn-primary" disabled={saving} onClick={saveName}>Save</button>
            <button className="btn-small" onClick={() => setNameDraft(null)}>Cancel</button>
          </div>
        )}
        <SettingsRow label="Owner" description={isOwner ? `${username} (you)` : server.ownerId.slice(0, 8)} />
        <SettingsRow label="Created" description={new Date(server.createdAt).toLocaleDateString()} />
      </SettingsCard>

      {!isOwner && (
        <SettingsCard title="Danger Zone">
          <SettingsRow label="Leave Server" description="You can rejoin with an invite code.">
            <button className="btn-small btn-danger" onClick={leave} disabled={leaving}>
              {leaving ? "Leaving..." : "Leave"}
            </button>
          </SettingsRow>
        </SettingsCard>
      )}
    </>
  );
}
