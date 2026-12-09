import { useId, useState, type FormEvent } from "react";
import type { MemberWithUser } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { checkNickname } from "@/lib/names.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Button, Dialog, Input } from "@/components/ui/index.js";
import { DialogError, DialogField } from "./DialogField.js";

/** Who the dialog renames, as they were when it opened. */
export type NicknameTarget = Pick<MemberWithUser, "serverId" | "userId" | "username" | "nickname">;

/**
 * Discord's Change nickname: what this server calls someone instead of their username. Yours, or
 * as an admin someone else's (the server holds them to its rules). Empty, or Reset nickname, goes
 * back to the username. Everyone sees the new name at once (member_nickname_updated).
 */
export function NicknameDialog({ target, onClose }: { target: NicknameTarget | null; onClose: () => void }) {
  // Each opening starts from the nickname they have then; closing unmounts it, playing its exit.
  return <NicknameDialogFor key={target ? `${target.serverId}:${target.userId}` : ""} target={target} onClose={onClose} />;
}

function NicknameDialogFor({ target, onClose }: { target: NicknameTarget | null; onClose: () => void }) {
  const formId = useId();
  const own = useAuthStore((s) => !!target && s.user?.id === target.userId);
  const server = useChatStore((s) => s.servers.find((sv) => sv.id === target?.serverId)?.name ?? "this server");
  const [draft, setDraft] = useState(target?.nickname ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<"save" | "reset" | null>(null);
  if (!target) return null;
  const had = target.nickname ?? null;

  async function save(text: string, which: "save" | "reset") {
    if (!target) return;
    const checked = checkNickname(text);
    if ("error" in checked) return setError(checked.error);
    if (checked.nickname === had) return onClose();
    setSaving(which);
    setError(null);
    try {
      const { nickname } = await api.setMemberNickname(target.serverId, target.userId, checked.nickname);
      // The gateway says so too; the answer shows it without waiting for that.
      useChatStore.setState((s) => ({
        members: s.members.map((m) => (m.userId === target.userId && m.serverId === target.serverId ? { ...m, nickname } : m)),
      }));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't change the nickname");
    } finally {
      setSaving(null);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    void save(draft, "save");
  }

  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title="Change nickname"
      description={own
        ? `Everyone in ${server} sees it instead of your username. Direct messages keep your username.`
        : `Everyone in ${server} sees it instead of ${target.username}.`}
      footer={(
        <>
          {had && (
            <Button variant="ghost" className="nickname-reset" onClick={() => void save("", "reset")} loading={saving === "reset"} disabled={!!saving}>
              Reset nickname
            </Button>
          )}
          <Button variant="ghost" onClick={onClose} disabled={!!saving}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" loading={saving === "save"} disabled={saving === "reset"}>Save</Button>
        </>
      )}
    >
      <form id={formId} className="dialog-form" onSubmit={submit}>
        <DialogField label="Nickname" hint="Up to 32 characters. Leave it empty to go by the username.">
          <Input
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setError(null);
            }}
            placeholder={target.username}
            invalid={!!error}
            autoComplete="off"
            spellCheck={false}
          />
        </DialogField>
        {error && <DialogError>{error}</DialogError>}
      </form>
    </Dialog>
  );
}
