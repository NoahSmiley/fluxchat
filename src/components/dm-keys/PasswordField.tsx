import { useState, type FormEvent, type ReactNode } from "react";
import { useCryptoStore } from "@/stores/crypto.js";
import { Button, Dialog, Input } from "@/components/ui/index.js";
import { DialogError } from "@/components/modals/DialogField.js";
import "./dm-keys.css";

/**
 * The Athion password and its button, where the person enters it to open their messages here.
 * Its keys take a moment to work out, so the button spins meanwhile. Cleared once it worked.
 */
export function PasswordField({ action, onSubmit, autoFocus, after }: {
  action: string;
  /** The error to show, or null once it worked. */
  onSubmit: (password: string) => Promise<string | null>;
  autoFocus?: boolean;
  after?: ReactNode;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    let failed: string | null;
    try {
      failed = await onSubmit(value);
    } catch {
      failed = "Something went wrong. Check your connection and try again.";
    }
    setBusy(false);
    setError(failed);
    if (!failed) setValue("");
  };

  return (
    <>
      <form className="dm-keys-unlock-form" onSubmit={submit}>
        <Input
          className="dm-keys-unlock-field"
          type="password"
          placeholder="Your Athion password"
          aria-label="Password"
          autoComplete="current-password"
          autoFocus={autoFocus}
          invalid={!!error}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
        />
        <Button type="submit" variant="primary" loading={busy} disabled={!value}>{action}</Button>
      </form>
      {error && <DialogError>{error}</DialogError>}
      {after}
    </>
  );
}

/**
 * Entering the password from a notice or Settings, on a computer that already reads its messages:
 * moving the account's keys to the password, letting a new computer open them, taking in a start
 * over from another computer, or setting up.
 */
export function PasswordDialog({ open, onClose, onDone, title, action, children }: {
  open: boolean;
  onClose: () => void;
  /** It worked (then it closes). */
  onDone?: () => void;
  title: string;
  action: string;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onClose={onClose} size="sm" title={title}>
      <div className="dm-keys-steps">
        <p className="dialog-text">{children}</p>
        <PasswordField
          action={action}
          autoFocus
          onSubmit={async (password) => {
            const error = await useCryptoStore.getState().enterPassword(password);
            if (!error) {
              onDone?.();
              onClose();
            }
            return error;
          }}
        />
      </div>
    </Dialog>
  );
}
