import { useState, type FormEvent, type ReactNode } from "react";
import { codeDigits, groupCode } from "@/lib/setup-code.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { Button, Dialog, Input } from "@/components/ui/index.js";
import { DialogError } from "@/components/modals/DialogField.js";
import "./dm-keys.css";

/** What someone with no password and nothing to choose one with is asked for (useCryptoStore's needsCode). */
export const CODE_TEXT = "Enter the setup code you were sent to choose one.";

/**
 * The setup code someone signed in to an account with no password was sent, and its button: 12
 * digits, grouped as typed and sent by themselves once the twelfth is in, as on the sign-in page.
 * It is checked for the signed-in account only, and then the password is chosen (enterCode).
 */
export function CodeField({ autoFocus }: { autoFocus?: boolean }) {
  const [digits, setDigits] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async (code: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    let failed: string | null;
    try {
      failed = await useCryptoStore.getState().enterCode(code);
    } catch {
      failed = "Something went wrong. Check your connection and try again.";
    }
    setBusy(false);
    setError(failed);
    if (!failed) setDigits("");
  };

  return (
    <>
      <form
        className="dm-keys-unlock-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (digits.length === 12) void send(digits);
        }}
      >
        <Input
          className="dm-keys-unlock-field"
          aria-label="Your code"
          placeholder="Enter your code"
          inputMode="numeric"
          autoComplete="one-time-code"
          spellCheck={false}
          autoFocus={autoFocus}
          invalid={!!error}
          disabled={busy}
          value={groupCode(digits)}
          onChange={(e) => {
            const next = codeDigits(e.target.value);
            setDigits(next);
            setError(null);
            if (next.length === 12 && digits.length < 12) void send(next);
          }}
        />
        <Button type="submit" variant="primary" loading={busy} disabled={digits.length < 12}>Continue</Button>
      </form>
      {error && <DialogError>{error}</DialogError>}
    </>
  );
}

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
