import { useId, useRef, useState } from "react";
import type { ServerWithRole } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { displayName } from "@/lib/names.js";
import { useChatStore } from "@/stores/chat/index.js";
import { leftServer } from "@/stores/chat/moderation.js";
import { setThreadCleanup } from "@/stores/chat/threads.js";
import { useUIStore } from "@/stores/ui.js";
import { chosenVoiceServer, setDefaultVoiceServer, useVoiceServers } from "@/stores/voiceServers.js";
import { Button, Input, Select } from "@/components/ui/index.js";
import { SettingsError, SettingsRow, SettingsSection, ToggleRow, useEscapeToCancel } from "./SettingsSection.js";

const formatDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

export function ServerOverviewTab({ server }: { server: ServerWithRole }) {
  const username = useAuthStore((s) => s.user?.username);
  const owner = useChatStore((s) => {
    const member = s.members.find((m) => m.serverId === server.id && m.userId === server.ownerId);
    return member && displayName(member);
  });
  const isOwner = server.role === "owner";
  const isAdmin = isOwner || server.role === "admin";
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState("");
  const editRef = useRef<HTMLDivElement>(null);
  const nameId = useId();
  const voiceServers = useVoiceServers();
  const voiceServer = chosenVoiceServer(voiceServers, server.voiceServer);
  useEscapeToCancel(nameDraft !== null, editRef, () => setNameDraft(null));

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
      await api.leaveServer(server.id);
      // Closed first, so the sheet leaves showing this page.
      useUIStore.getState().closeSettings();
      leftServer(server.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to leave server");
      setLeaving(false);
    }
  }

  return (
    <>
      {error && <SettingsError>{error}</SettingsError>}

      <SettingsSection label="Server">
        {nameDraft === null ? (
          <SettingsRow label="Name" description={server.name}>
            {isOwner && <Button onClick={() => setNameDraft(server.name)}>Rename</Button>}
          </SettingsRow>
        ) : (
          <SettingsRow label="Name" htmlFor={nameId}>
            <div ref={editRef} className="settings-actions">
              <Input
                id={nameId}
                className="settings-field"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") saveName();
                }}
                autoFocus
              />
              <Button variant="ghost" onClick={() => setNameDraft(null)}>Cancel</Button>
              <Button variant="primary" onClick={saveName} loading={saving}>Save</Button>
            </div>
          </SettingsRow>
        )}
        <SettingsRow label="Owner" description={isOwner ? `${username} (you)` : (owner ?? server.ownerId.slice(0, 8))} />
        <SettingsRow label="Created" description={formatDate(server.createdAt)} />
      </SettingsSection>

      <SettingsSection label="Threads">
        <ToggleRow
          label="Clean up old threads automatically"
          description="Quiet threads move to Archived after a day, three days or a week, by how busy they were, and stop being followed. Threads nobody wrote in are deleted after a day."
          checked={server.threadCleanup ?? true}
          disabled={!isAdmin}
          onChange={(on) => {
            setError("");
            setThreadCleanup(server.id, on).catch(() => setError("Couldn't change cleaning up threads. Try again."));
          }}
        />
      </SettingsSection>

      {voiceServer && (
        <SettingsSection label="Voice">
          <SettingsRow
            label="Voice server"
            description={`Where calls and streams run, unless a room has its own choice (right-click the room). Calls going on stay where they are.${isAdmin ? "" : ` Now ${voiceServer.name}.`}`}
          >
            {isAdmin && (
              <Select
                aria-label="Voice server"
                width={180}
                value={voiceServer.id}
                onChange={(id) => {
                  setError("");
                  setDefaultVoiceServer(server.id, id).catch(() => setError("Couldn't change the voice server. Try again."));
                }}
                options={voiceServers.map((s) => ({ value: s.id, label: s.name, ...(!s.up && { description: "Not answering right now" }) }))}
              />
            )}
          </SettingsRow>
        </SettingsSection>
      )}

      {!isOwner && (
        <SettingsSection label="Membership">
          <SettingsRow label="Leave server" description="You can only come back with a new invite, as a new account.">
            <Button variant="danger" onClick={leave} loading={leaving}>Leave server</Button>
          </SettingsRow>
        </SettingsSection>
      )}
    </>
  );
}
