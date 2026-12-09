import { useId, useState, type FormEvent } from "react";
import { useCryptoStore, type KeyChangeDialog as Change } from "@/stores/crypto.js";
import { Button, Dialog, Input } from "@/components/ui/index.js";
import { DialogError, DialogField } from "@/components/modals/DialogField.js";
import "./dm-keys.css";

function Explain({ change }: { change: Change }) {
  if (change.what.kind === "remove") {
    return (
      <>
        <p className="dialog-text">
          It keeps the messages it already has, but can't read anything new. Your account gets a new encryption key, and
          the people you talk to are told it changed.
        </p>
        <p className="dialog-text">
          It's signed out of Flux, and can't open your messages again without your password. If someone else might know
          your password, change it too.
        </p>
      </>
    );
  }
  return (
    <>
      <p className="dialog-text">
        Your account gets a new encryption key, and Flux signs you out everywhere else. Messages none of your other
        computers has are lost. The people you talk to still have them, and can share them with you again.
      </p>
      <p className="dialog-text">
        If one of your computers still has your messages, open Flux there instead and enter your password in Settings,
        Privacy: then this computer can open them too.
      </p>
    </>
  );
}

/** The change's form: what it does, then the password that confirms it. */
function ConfirmForm({ change, formId }: { change: Change; formId: string }) {
  const [password, setPassword] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (password && !change.busy) void useCryptoStore.getState().confirmChange(password);
  };
  return (
    <form id={formId} className="dm-keys-steps" onSubmit={submit}>
      <Explain change={change} />
      <DialogField label="Your password">
        <Input
          type="password"
          aria-label="Your password"
          autoComplete="current-password"
          autoFocus
          invalid={!!change.error}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </DialogField>
      {change.error && <DialogError>{change.error}</DialogError>}
    </form>
  );
}

/**
 * Removing a computer or starting over: each gives the account a new key, so the person confirms
 * it with their Athion password, here in Flux (docs/E2EE.md, "A fresh sign-in").
 */
export function KeyChangeDialog() {
  const change = useCryptoStore((s) => s.change);
  const { closeChange } = useCryptoStore.getState();
  const formId = useId();
  const what = change?.what;
  return (
    <Dialog
      open={!!change}
      onClose={closeChange}
      size="md"
      title={what?.kind === "remove" ? `Remove ${what.deviceName}?` : "Start over?"}
      footer={change && (
        <>
          <Button variant="ghost" onClick={closeChange}>Cancel</Button>
          <Button type="submit" form={formId} variant="danger" loading={change.busy}>
            {change.what.kind === "remove" ? "Remove computer" : "Start over"}
          </Button>
        </>
      )}
    >
      {change && <ConfirmForm key={JSON.stringify(change.what)} change={change} formId={formId} />}
    </Dialog>
  );
}
