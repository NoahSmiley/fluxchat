import { useId, useState, type FormEvent } from "react";
import { MIN_PASSWORD_LENGTH, PASSWORD_PROBLEM_TEXT, PASSWORD_RISKS, passwordProblem } from "@/lib/password/rules.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { Button, Dialog, Input } from "@/components/ui/index.js";
import { DialogError, DialogField } from "@/components/modals/DialogField.js";
import { CODE_TEXT, CodeField, PasswordDialog } from "./PasswordField.js";
import "./dm-keys.css";

/** Why a computer that has the messages asks for the password after it changed or was reset. */
export const RESET_TEXT = "Your Athion password changed (reset by email, or changed on another computer or on athion.me). Enter the new one here: this computer has your messages, and moves them to it so your other computers can open them. Until then, don't reinstall Flux or clear its data on this computer.";

/**
 * After a reset by email, on a computer that has the messages (docs/E2EE.md, "A password changed or reset"):
 * the new password moves the keys to the new vault. It opens once when the app finds the reset;
 * the notice in a conversation and Settings, Privacy go on asking until the password is entered.
 */
export function ResetPasswordDialog() {
  const open = useCryptoStore((s) => s.resetAsk);
  return (
    <PasswordDialog open={open} onClose={useCryptoStore.getState().closeResetAsk} title="Your password changed" action="Continue">
      {RESET_TEXT}
    </PasswordDialog>
  );
}

/** What someone accepts with a password, said wherever one is chosen or changed (docs/E2EE.md). */
function PasswordRisks() {
  return (
    <ul className="dm-keys-risks" aria-label="Good to know">
      {PASSWORD_RISKS.map((risk) => <li key={risk}>{risk}</li>)}
    </ul>
  );
}

/** A new password, twice. */
function NewPassword({ value, repeat, onValue, onRepeat, invalid, autoFocus }: {
  value: string;
  repeat: string;
  onValue: (value: string) => void;
  onRepeat: (value: string) => void;
  invalid: boolean;
  autoFocus?: boolean;
}) {
  return (
    <>
      <DialogField label="New password" hint={`At least ${MIN_PASSWORD_LENGTH} characters. A few words you'll remember work well.`}>
        <Input
          type="password"
          aria-label="New password"
          autoComplete="new-password"
          autoFocus={autoFocus}
          invalid={invalid}
          value={value}
          onChange={(e) => onValue(e.target.value)}
        />
      </DialogField>
      <DialogField label="Repeat it">
        <Input
          type="password"
          aria-label="Repeat it"
          autoComplete="new-password"
          invalid={invalid}
          value={repeat}
          onChange={(e) => onRepeat(e.target.value)}
        />
      </DialogField>
    </>
  );
}

/** What's wrong with a new password typed twice, before anything is worked out or sent; null if nothing. */
function newPasswordError(value: string, repeat: string): string | null {
  const user = useAuthStore.getState().user;
  const problem = passwordProblem(value, { username: user?.username, email: user?.email });
  if (problem) return PASSWORD_PROBLEM_TEXT[problem];
  return value === repeat ? null : "The two passwords don't match.";
}

/**
 * Someone who joined with a setup code chooses their Athion password, here in Flux, before
 * anything about their DM keys: those are set up with it straight after. When this computer has
 * nothing to choose it with (joined in 0.7, needsCode), the setup code they were sent comes first.
 */
export function ChoosePasswordDialog() {
  const open = useCryptoStore((s) => s.choosing);
  const needsCode = useCryptoStore((s) => s.needsCode);
  const formId = useId();
  const [value, setValue] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    if (busy) return;
    setValue("");
    setRepeat("");
    setError(null);
    useCryptoStore.getState().closeChoosePassword();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const wrong = newPasswordError(value, repeat);
    setError(wrong);
    if (wrong) return;
    setBusy(true);
    const failed = await useCryptoStore.getState().choosePassword(value);
    setBusy(false);
    setError(failed);
    if (!failed) {
      setValue("");
      setRepeat("");
    }
  };

  if (needsCode) {
    return (
      <Dialog open={open} onClose={close} size="md" title="Choose your password" footer={<Button variant="ghost" onClick={close}>Later</Button>}>
        <div className="dm-keys-steps">
          <p className="dialog-text">{CODE_TEXT}</p>
          <CodeField autoFocus />
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog
      open={open}
      onClose={close}
      size="md"
      title="Choose your password"
      footer={(
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>Later</Button>
          <Button type="submit" form={formId} variant="primary" loading={busy}>Choose password</Button>
        </>
      )}
    >
      <form id={formId} className="dm-keys-steps" onSubmit={submit}>
        <p className="dialog-text">
          Your Athion password signs you in to Flux, athion.me, Volumes and Prime. In Flux, it also opens your messages
          on any computer you sign in on.
        </p>
        <NewPassword value={value} repeat={repeat} onValue={setValue} onRepeat={setRepeat} invalid={!!error} autoFocus />
        <PasswordRisks />
        {error && <DialogError>{error}</DialogError>}
      </form>
    </Dialog>
  );
}

/**
 * Changing the Athion password: the current one, then the new one twice. The vault that opens the
 * messages moves to the new password; nothing else changes.
 */
export function ChangePasswordDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const formId = useId();
  const [current, setCurrent] = useState("");
  const [value, setValue] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const close = () => {
    if (busy) return;
    setCurrent("");
    setValue("");
    setRepeat("");
    setError(null);
    setDone(false);
    onClose();
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !current) return;
    const wrong = newPasswordError(value, repeat);
    setError(wrong);
    if (wrong) return;
    setBusy(true);
    const failed = await useCryptoStore.getState().changePassword(current, value);
    setBusy(false);
    setError(failed);
    if (!failed) {
      setCurrent("");
      setValue("");
      setRepeat("");
      setDone(true);
    }
  };

  if (done) {
    return (
      <Dialog open={open} onClose={close} size="md" title="Password changed" footer={<Button variant="primary" onClick={close}>Done</Button>}>
        <p className="dialog-text">
          Use your new password from now on, in Flux and on athion.me. Flux signed you out on your other computers: sign in there with
          the new password, and your messages open as before. The old password opens nothing written from now on.
        </p>
      </Dialog>
    );
  }
  return (
    <Dialog
      open={open}
      onClose={close}
      size="md"
      title="Change your password"
      footer={(
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" loading={busy}>Change password</Button>
        </>
      )}
    >
      <form id={formId} className="dm-keys-steps" onSubmit={submit}>
        <DialogField label="Current password">
          <Input
            type="password"
            aria-label="Current password"
            autoComplete="current-password"
            autoFocus
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </DialogField>
        <NewPassword value={value} repeat={repeat} onValue={setValue} onRepeat={setRepeat} invalid={!!error} />
        <PasswordRisks />
        {error && <DialogError>{error}</DialogError>}
      </form>
    </Dialog>
  );
}
