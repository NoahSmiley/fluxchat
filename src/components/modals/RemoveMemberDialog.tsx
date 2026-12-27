import { useState } from "react";
import * as api from "@/lib/api/index.js";
import { Button, Dialog } from "@/components/ui/index.js";
import { DialogError } from "./DialogField.js";

/** Who is being removed: `name` as the server shows them. */
export interface RemoveTarget {
  serverId: string;
  userId: string;
  name: string;
}

/**
 * Asks before an admin removes someone (the owner anyone else, admins members): the only way
 * back is a new invite, which makes a new account. Everyone's list, this one included, drops them when the
 * server says they left.
 */
export function RemoveMemberDialog({ target, onClose }: { target: RemoveTarget | null; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function close() {
    setError("");
    onClose();
  }

  async function remove() {
    if (!target) return;
    setBusy(true);
    setError("");
    try {
      await api.removeMember(target.serverId, target.userId);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't remove them");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={!!target}
      onClose={close}
      size="sm"
      title={target ? `Remove ${target.name}` : undefined}
      description="They leave the server and any room they're in at once. They can only come back with a new invite, as a new account."
      footer={(
        <>
          <Button variant="ghost" onClick={close}>Cancel</Button>
          <Button variant="danger" onClick={remove} loading={busy}>Remove</Button>
        </>
      )}
    >
      {error ? <DialogError>{error}</DialogError> : null}
    </Dialog>
  );
}
