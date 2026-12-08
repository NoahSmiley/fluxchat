import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Check, Copy, Download } from "lucide-react";
import { formatRecoveryKey, recoveryKeyGroups } from "@/lib/dm-keys/recovery-key.js";
import { holdsPasswordToken, holdsSetupPass } from "@/lib/setup-code.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore, type RecoveryDialog, type RecoveryPurpose } from "@/stores/crypto.js";
import { Button, Dialog, Input, Spinner } from "@/components/ui/index.js";
import { CallCode } from "@/components/voice/CallSecurity.js";
import { DialogError, DialogField } from "@/components/modals/DialogField.js";
import "./dm-keys.css";

const TITLES: Record<RecoveryPurpose["kind"], string> = {
  setup: "Save your recovery key",
  replace: "Your new recovery key",
  "start-over": "Your new recovery key",
  remove: "Your new recovery key",
};

const DONE: Record<RecoveryPurpose["kind"], string> = {
  setup: "Done",
  replace: "Use this key",
  "start-over": "Start over",
  remove: "Remove computer",
};

function intro(purpose: RecoveryPurpose): string {
  switch (purpose.kind) {
    case "setup":
      return "Your direct messages are end-to-end encrypted. This key unlocks them on a new computer, or after Flux's data is cleared. Flux can't show it again or reset it.";
    case "replace":
      return "It replaces your current recovery key, which stops working. Save this one somewhere safe.";
    case "start-over":
      return "Flux makes you a new encryption key, and this recovery key for it. Save it somewhere safe.";
    case "remove":
      return `Removing ${purpose.deviceName} gives your account a new encryption key and this new recovery key. Your old recovery key stops working.`;
  }
}

/**
 * A key change asks Athion first (the server holds it to that): the person approves Flux in
 * their browser, as when signing in.
 */
function Approve({ dialog }: { dialog: RecoveryDialog }) {
  const approval = dialog.approval;
  const purpose = dialog.purpose;
  // Someone who joined with a code and has no password yet chooses one on Athion's page.
  const asks = holdsPasswordToken(useAuthStore((s) => s.user?.id)) ? "asks you to choose a password" : "asks for your password";
  const what = purpose.kind === "remove"
    ? `Removing ${purpose.deviceName} gives your account a new encryption key`
    : purpose.kind === "setup"
      ? "Setting up gives your account its encryption key"
      : "Starting over gives your account a new encryption key";
  return (
    <div className="dm-keys-steps" aria-live="polite">
      <p className="dialog-text">
        {what}, so Athion {asks} to confirm it's you. Continue in your browser, then come back here.
      </p>
      {approval?.step === "waiting" && (
        <p className="dm-keys-waiting">
          <Spinner size={14} label="Waiting for your approval" />
          Waiting for you to approve Flux in your browser.
        </p>
      )}
      {approval?.step === "ask" && approval.error && <DialogError>{approval.error}</DialogError>}
    </div>
  );
}

/** Two different groups to type back, 1-based. */
function pickGroups(): [number, number] {
  const first = 1 + Math.floor(Math.random() * 8);
  const second = 1 + ((first + Math.floor(Math.random() * 7)) % 8);
  return first < second ? [first, second] : [second, first];
}

/** The key as a file: what it is, whose, and what to do with it. */
function fileText(digits: string, username: string): string {
  const day = new Date().toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
  return [
    "Flux recovery key",
    "",
    formatRecoveryKey(digits),
    "",
    `Account: ${username}`,
    `Saved: ${day}`,
    "",
    "This key unlocks your Flux direct messages on a new computer. Keep it somewhere",
    "safe and private. Flux can't show it again or reset it.",
    "",
  ].join("\n");
}

function ShowKey({ dialog }: { dialog: RecoveryDialog }) {
  const username = useAuthStore((s) => s.user?.username ?? "");
  const [copied, setCopied] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const formatted = formatRecoveryKey(dialog.digits);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(formatted);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access was denied; the key is still on screen.
    }
  };
  // The shell asks where in a save dialog (Documents first). The file is written there once the
  // change is done: until then this key isn't valid, and the place may hold the old key's file.
  const save = async () => {
    setSaveError(false);
    try {
      await useCryptoStore.getState().chooseRecoveryFile(fileText(dialog.digits, username));
    } catch {
      setSaveError(true);
    }
  };

  return (
    <div className="dm-keys-steps">
      <p className="dialog-text">{intro(dialog.purpose)}</p>
      <div className="dm-keys-code">
        <CallCode code={formatted} label="Recovery key" perLine={4} />
        <div className="dm-keys-code-actions">
          <Button size="sm" icon={copied ? <Check /> : <Copy />} onClick={copy}>{copied ? "Copied" : "Copy"}</Button>
          <Button size="sm" icon={<Download />} onClick={save}>Save to file</Button>
        </div>
      </div>
      {dialog.file && !dialog.done && <p className="dm-keys-note">It will be saved as {dialog.file.path} when you finish.</p>}
      {dialog.done && dialog.error && <DialogError>{dialog.error}</DialogError>}
      {saveError && <DialogError>The file couldn't be saved. Copy the key instead.</DialogError>}
      <p className="dm-keys-note">Keep it where you keep other important things: a password manager, or on paper.</p>
    </div>
  );
}

function ConfirmKey({ dialog, groups, formId, onConfirm }: {
  dialog: RecoveryDialog;
  groups: [number, number];
  formId: string;
  onConfirm: () => void;
}) {
  const [typed, setTyped] = useState(["", ""]);
  const [wrong, setWrong] = useState(false);
  const expected = recoveryKeyGroups(dialog.digits);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const ok = groups.every((g, i) => typed[i].replace(/\D/g, "") === expected[g - 1]);
    setWrong(!ok);
    if (ok) onConfirm();
  };

  return (
    <form id={formId} className="dm-keys-steps" onSubmit={submit}>
      <p className="dialog-text">
        To check you saved it, type groups {groups[0]} and {groups[1]} of your recovery key.
      </p>
      <div className="dm-keys-confirm">
        {groups.map((g, i) => (
          <DialogField key={g} label={`Group ${g}`}>
            <Input
              inputMode="numeric"
              autoComplete="off"
              maxLength={5}
              value={typed[i]}
              invalid={wrong}
              aria-label={`Group ${g}`}
              autoFocus={i === 0}
              onChange={(e) => setTyped((t) => t.map((v, j) => (j === i ? e.target.value : v)))}
            />
          </DialogField>
        ))}
      </div>
      {wrong && <DialogError>Those groups don't match the key. Check what you saved, or go back to see it again.</DialogError>}
      {dialog.error && <DialogError>{dialog.error}</DialogError>}
    </form>
  );
}

/**
 * Shows a new recovery key, asks for two of its groups back, then does what it is for. A key
 * change gets its fresh Athion approval before all that.
 */
export function RecoveryKeyDialog() {
  const dialog = useCryptoStore((s) => s.recovery);
  const { closeRecovery, confirmRecovery, approve, cancelApproval } = useCryptoStore.getState();
  const [step, setStep] = useState<"show" | "confirm">("show");
  const [groups, setGroups] = useState(pickGroups);
  const [shown, setShown] = useState<string | null>(null);
  const formId = useId();

  // A new key starts at its first step.
  if (dialog && dialog.digits !== shown) {
    setShown(dialog.digits);
    setStep("show");
    setGroups(pickGroups());
  }

  const kind = dialog?.purpose.kind ?? "setup";
  const approving = !!dialog?.approval && dialog.approval.step !== "approved";
  const waiting = dialog?.approval?.step === "waiting";
  // Joined with a code: it approves setting up (src/lib/setup-code.ts), so the key shows without
  // "Confirm it's you". Once per key, and again if that approval runs out before the end; if
  // the code can't, the usual approval asks, saying why.
  const userId = useAuthStore((s) => s.user?.id);
  const codeTried = useRef<string | null>(null);
  const codeRunning = useRef(false);
  const attempt = dialog ? `${dialog.digits}:${dialog.finishWhenApproved ? 1 : 0}` : null;
  const codeApproves = kind === "setup" && dialog?.approval?.step === "ask" && holdsSetupPass(userId);
  useEffect(() => {
    if (!codeApproves || codeTried.current === attempt) return;
    codeTried.current = attempt;
    codeRunning.current = true;
    void approve().finally(() => {
      codeRunning.current = false;
    });
  }, [codeApproves, attempt, approve]);
  // Nothing shows while the code approves, nor on the render before it starts to.
  if ((waiting && codeRunning.current) || (codeApproves && codeTried.current !== attempt)) return null;
  if (dialog && approving) {
    return (
      <Dialog
        open
        onClose={closeRecovery}
        size="md"
        title="Confirm it's you"
        footer={(
          <>
            {import.meta.env.DEV && !waiting && <Button variant="ghost" onClick={() => approve(true)}>Approve locally (dev)</Button>}
            <Button variant="ghost" onClick={waiting ? cancelApproval : closeRecovery}>Cancel</Button>
            <Button variant="primary" loading={waiting} onClick={() => approve()}>Continue in browser</Button>
          </>
        )}
      >
        <Approve dialog={dialog} />
      </Dialog>
    );
  }
  if (dialog?.done) {
    return (
      <Dialog open onClose={closeRecovery} size="md" title={TITLES[kind]} footer={<Button variant="primary" onClick={closeRecovery}>Close</Button>}>
        <ShowKey dialog={dialog} />
      </Dialog>
    );
  }
  return (
    <Dialog
      open={!!dialog}
      onClose={closeRecovery}
      size="md"
      title={TITLES[kind]}
      footer={dialog && (step === "show" ? (
        <>
          <Button variant="ghost" onClick={closeRecovery}>{kind === "setup" ? "Later" : "Cancel"}</Button>
          <Button variant="primary" onClick={() => setStep("confirm")}>I saved it</Button>
        </>
      ) : (
        <>
          <Button variant="ghost" onClick={() => setStep("show")} disabled={dialog.busy}>Back</Button>
          <Button type="submit" form={formId} variant={kind === "remove" || kind === "start-over" ? "danger" : "primary"} loading={dialog.busy}>
            {DONE[kind]}
          </Button>
        </>
      ))}
    >
      {dialog && (step === "show"
        ? <ShowKey dialog={dialog} />
        : <ConfirmKey dialog={dialog} groups={groups} formId={formId} onConfirm={confirmRecovery} />)}
    </Dialog>
  );
}
