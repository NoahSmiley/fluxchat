import { useCryptoStore } from "@/stores/crypto.js";
import { Button, Dialog, Spinner } from "@/components/ui/index.js";
import { DialogError } from "@/components/modals/DialogField.js";
import "./dm-keys.css";

/**
 * Puts this computer's key backup version back on a server that has gone behind it (docs/E2EE.md,
 * "A server gone back"). Athion asks for the password when the account key differs, as for any
 * change of the key.
 */
export function RestoreDialog() {
  const restore = useCryptoStore((s) => s.restore);
  const { closeRestore, restoreServer } = useCryptoStore.getState();
  const waiting = restore?.step === "waiting";
  return (
    <Dialog
      open={!!restore}
      onClose={closeRestore}
      size="md"
      title="Put your keys back on the server"
      footer={(
        <>
          {import.meta.env.DEV && !waiting && <Button variant="ghost" onClick={() => void restoreServer(true)}>Approve locally (dev)</Button>}
          <Button variant="ghost" onClick={closeRestore}>Cancel</Button>
          <Button variant="primary" loading={waiting} onClick={() => void restoreServer()}>Continue in browser</Button>
        </>
      )}
    >
      <div className="dm-keys-steps" aria-live="polite">
        <p className="dialog-text">
          Your Flux server has an older copy of your encryption keys than this computer, as when it's restored from a backup.
          Until this computer's are back on it, your computers can't save changes to your keys, and the people you talk to may
          be shown an old key of yours. If that copy is from before a change of your account key, or from before you set up,
          Athion asks for your password to confirm it's you.
        </p>
        {waiting && (
          <p className="dm-keys-waiting">
            <Spinner size={14} label="Putting your keys back" />
            Waiting for you to approve Flux in your browser, if it asks.
          </p>
        )}
        {restore?.error && <DialogError>{restore.error}</DialogError>}
      </div>
    </Dialog>
  );
}
