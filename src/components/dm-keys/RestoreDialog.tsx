import { useId, useState, type FormEvent } from "react";
import { useCryptoStore } from "@/stores/crypto.js";
import { Button, Dialog, Input, Spinner } from "@/components/ui/index.js";
import { DialogError, DialogField } from "@/components/modals/DialogField.js";
import "./dm-keys.css";

/**
 * Puts this computer's key backup version back on a server that has gone behind it (docs/E2EE.md,
 * "A server gone back"). When that changes the account's key back, the password confirms it, as
 * for any change of the key.
 */
export function RestoreDialog() {
  const restore = useCryptoStore((s) => s.restore);
  const { closeRestore, restoreServer } = useCryptoStore.getState();
  const formId = useId();
  const [password, setPassword] = useState("");
  const [wasOpen, setWasOpen] = useState(false);
  const working = restore?.step === "working";
  const checking = restore?.step === "checking";

  // Each time it opens, the field starts empty.
  if (!!restore !== wasOpen) {
    setWasOpen(!!restore);
    if (restore) setPassword("");
  }
  const close = closeRestore;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!restore || restore.step !== "ask" || (restore.password && !password)) return;
    void restoreServer(restore.password ? password : undefined);
  };

  return (
    <Dialog
      open={!!restore}
      onClose={close}
      size="md"
      title="Put your keys back on the server"
      footer={(
        <>
          <Button variant="ghost" onClick={close}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" loading={working} disabled={checking}>Put mine back</Button>
        </>
      )}
    >
      <form id={formId} className="dm-keys-steps" aria-live="polite" onSubmit={submit}>
        <p className="dialog-text">
          Your Flux server has an older copy of your encryption keys than this computer, as when it's restored from a backup.
          Until this computer's are back on it, your computers can't save changes to your keys, and the people you talk to may
          be shown an old key of yours.
        </p>
        {checking && (
          <p className="dm-keys-waiting">
            <Spinner size={14} label="Checking your keys" />
            Checking your keys
          </p>
        )}
        {restore?.password && (
          <DialogField label="Your password" hint="That copy is from before a change of your account's key, so confirm it's you.">
            <Input
              type="password"
              aria-label="Your password"
              autoComplete="current-password"
              autoFocus
              invalid={!!restore.error}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </DialogField>
        )}
        {restore?.error && <DialogError>{restore.error}</DialogError>}
      </form>
    </Dialog>
  );
}
