import { useState, type FormEvent, type ReactNode } from "react";
import type { UnlockResult } from "@/lib/dm-keys/account.js";
import { Button, Input } from "@/components/ui/index.js";
import { DialogError } from "@/components/modals/DialogField.js";
import "./dm-keys.css";

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });

/** What to tell someone whose recovery key didn't open anything. */
export function unlockError(result: UnlockResult): string | null {
  if (result.ok) return null;
  if (result.reason === "format") return "A recovery key is 40 digits.";
  if (result.reason === "older") {
    return result.replacedAt
      ? `That's an older recovery key. It was replaced on ${day(result.replacedAt)}. Enter the newest one.`
      : "That's an older recovery key. Enter the newest one.";
  }
  return "That recovery key doesn't match. Check each digit and try again.";
}

/** A field for a recovery key, typed or pasted with or without spaces and dashes, and its button. */
export function RecoveryKeyField({ action, onSubmit, autoFocus, after }: {
  action: string;
  /** The error to show, or null once it worked. */
  onSubmit: (input: string) => Promise<string | null>;
  autoFocus?: boolean;
  after?: ReactNode;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!value.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      setError(await onSubmit(value));
    } catch {
      setError("Something went wrong. Check your connection and try again.");
    }
    setBusy(false);
  };

  return (
    <>
      <form className="dm-keys-unlock-form" onSubmit={submit}>
        <Input
          className="dm-keys-unlock-field"
          placeholder="12345 67890 ..."
          aria-label="Recovery key"
          autoComplete="off"
          spellCheck={false}
          autoFocus={autoFocus}
          invalid={!!error}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
        />
        <Button type="submit" variant="primary" loading={busy} disabled={!value.trim()}>{action}</Button>
      </form>
      {error && <DialogError>{error}</DialogError>}
      {after}
    </>
  );
}
