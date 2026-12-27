import { useId, useState, type FormEvent } from "react";
import type { NewAccountCode } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { groupCode } from "@/lib/account-code.js";
import { Button, Dialog, Input } from "@/components/ui/index.js";
import { DialogError, DialogField } from "./DialogField.js";
import "./account-code.css";

/** What code to make: an invite, or one for a member's new password. `name` as the server shows them. */
export type AccountCodeTarget = { serverId: string } & ({ kind: "invite" } | { kind: "reset"; userId: string; name: string });

const until = (iso: string) => new Date(iso).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });

/**
 * Makes a one-use code (an invite, or a member's password code) and shows it, once: the server
 * keeps only a hash of it. The admin passes it on themselves.
 */
export function AccountCodeDialog({ target, onClose, onMade }: { target: AccountCodeTarget | null; onClose: () => void; onMade?: () => void }) {
  // Each opening starts afresh, so a code never outlives the dialog that showed it.
  if (!target) return null;
  return <AccountCodeFor target={target} onClose={onClose} onMade={onMade} />;
}

function AccountCodeFor({ target, onClose, onMade }: { target: AccountCodeTarget; onClose: () => void; onMade?: () => void }) {
  const formId = useId();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<NewAccountCode | null>(null);
  const [copied, setCopied] = useState(false);
  const invite = target.kind === "invite";

  async function make(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setMade(target.kind === "invite"
        ? await api.createInvite(target.serverId, note.trim())
        : await api.createPasswordCode(target.serverId, target.userId));
      onMade?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't make a code");
    } finally {
      setBusy(false);
    }
  }

  if (made) {
    const digits = groupCode(made.code);
    return (
      <Dialog
        open
        onClose={onClose}
        size="sm"
        title={invite ? "Invite" : `Password code for ${target.name}`}
        description={invite
          ? "Send this to the person you're inviting. On Flux's sign-in page they choose “I have a code”, then a username and password."
          : `Give this to ${target.name}, somewhere you're sure it's them: whoever has it can sign in as them. On Flux's sign-in page they choose “I have a code”, then a new password.`}
        footer={(
          <>
            <Button
              onClick={() => navigator.clipboard.writeText(digits).then(() => setCopied(true), () => setError("Couldn't copy it. Select it and copy it yourself."))}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
            <Button variant="primary" onClick={onClose}>Done</Button>
          </>
        )}
      >
        <p className="account-code" aria-label="The code">{digits}</p>
        <p className="account-code-note">It works once, until {until(made.expiresAt)}. Flux can't show it again.</p>
        {error && <DialogError>{error}</DialogError>}
      </Dialog>
    );
  }
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={invite ? "Invite someone" : `Reset ${target.name}'s password`}
      description={invite
        ? "Makes a code that lets one person create an account here. It works once, for 7 days."
        : "Makes a code they choose a new password with. Their old password works until they use it; then they are signed out everywhere, and messages none of their computers still has are lost."}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" loading={busy}>Make code</Button>
        </>
      )}
    >
      <form id={formId} className="dialog-form" onSubmit={make}>
        {invite && (
          <DialogField label="Who it's for" hint="Only admins see this. You can leave it empty.">
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={64} autoComplete="off" autoFocus />
          </DialogField>
        )}
        {error && <DialogError>{error}</DialogError>}
      </form>
    </Dialog>
  );
}
