import { useId, useRef, useState } from "react";
import type { ServerWithRole } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import type { ServerChoice } from "@/lib/api/voice.js";
import { useAuthStore } from "@/stores/auth.js";
import { displayName } from "@/lib/names.js";
import { useChatStore } from "@/stores/chat/index.js";
import { leftServer } from "@/stores/chat/moderation.js";
import { setThreadCleanup } from "@/stores/chat/threads.js";
import { useUIStore } from "@/stores/ui.js";
import { chosenServer, setDefaultServer, useServersFor, type Job } from "@/stores/serverChoices.js";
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

      <ServerJobs server={server} isAdmin={isAdmin} setError={setError} />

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

/** Which server does what by default, once there are several to choose from. */
function ServerJobs({ server, isAdmin, setError }: { server: ServerWithRole; isAdmin: boolean; setError: (error: string) => void }) {
  const voice = useServersFor("voiceServer");
  const music = useServersFor("musicServer");
  const files = useServersFor("fileServer");

  function row(job: Job, label: string, servers: ServerChoice[], what: string) {
    const chosen = chosenServer(servers, server[job]);
    if (!chosen) return null;
    return (
      <SettingsRow label={label} description={`${what}${isAdmin ? "" : ` Now ${chosen.name}.`}`}>
        {isAdmin && (
          <Select
            aria-label={label}
            width={180}
            value={chosen.id}
            onChange={(id) => {
              setError("");
              setDefaultServer(server.id, job, id).catch(() => setError(`Couldn't change the ${label.toLowerCase()}. Try again.`));
            }}
            options={servers.map((s) => ({ value: s.id, label: s.name, ...(!s.up && { description: "Not answering right now" }) }))}
          />
        )}
      </SettingsRow>
    );
  }
  return (
    <>
      {(voice.length > 0 || music.length > 0) && (
        <SettingsSection label="Rooms">
          {row("voiceServer", "Voice server", voice, "Where calls and streams run, unless a room has its own choice (right-click the room). Calls going on stay where they are.")}
          {row("musicServer", "Music server", music, "Whose library rooms search and play, unless a room has its own choice. Tracks already queued stay.")}
        </SettingsSection>
      )}
      {files.length > 0 && (
        <SettingsSection label="Servers">
          {row("fileServer", "Image and file server", files, `Which one sends the images and files people open. ${files[0].name} gets every upload first, and sends those the other doesn't have yet.`)}
          {isAdmin && files.map((s) => s.copy && (
            <SettingsRow key={s.id} label={`Copy on ${s.name}`} description={describeCopy(s.copy, files[0].name)} />
          ))}
        </SettingsSection>
      )}
    </>
  );
}

/** How a server's live copy of the main one stands. */
function describeCopy({ standing, filesToCome }: NonNullable<ServerChoice["copy"]>, main: string): string {
  switch (standing) {
    case "away": return "Not answering right now, so it's missing what is new.";
    case "otherVersion": return `Stopped: its database differs from the one on ${main}. Both must run the same version of Flux.`;
    case "catchingUp": return "Catching up.";
    case "current": {
      const files = filesToCome === 0 ? "" : ` ${filesToCome === 1 ? "1 file isn't" : `${filesToCome} files aren't`} copied yet.`;
      return `Has every message, account and setting.${files}`;
    }
  }
}
