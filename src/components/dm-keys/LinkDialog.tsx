import { useEffect, useId, useState, type FormEvent } from "react";
import { useCryptoStore, type LinkState } from "@/stores/crypto.js";
import { Button, Dialog, Input, Spinner } from "@/components/ui/index.js";
import { CallCode } from "@/components/voice/CallSecurity.js";
import { DialogError, DialogField } from "@/components/modals/DialogField.js";
import "./dm-keys.css";

function Waiting({ children }: { children: string }) {
  return (
    <p className="dm-keys-waiting">
      <Spinner size={14} label={children} />
      {children}
    </p>
  );
}

/** The new computer's side: ask, show the code, wait for it to be typed on the other computer. */
function NewComputer({ link }: { link: Extract<LinkState, { role: "new" }> }) {
  return (
    <div className="dm-keys-steps">
      {link.step === "waiting" && (
        <>
          <p className="dialog-text">
            On a computer where you can read your messages, open Settings, then Privacy, and choose Add a computer.
          </p>
          <Waiting>Waiting for your other computer</Waiting>
        </>
      )}
      {link.step === "code" && link.code && (
        <>
          <p className="dialog-text">Type this code on your other computer.</p>
          <div className="dm-keys-code"><CallCode code={link.code} label="Linking code" /></div>
          <Waiting>Waiting for your other computer</Waiting>
        </>
      )}
      {link.step === "done" && <p className="dialog-text">This computer is linked. Your messages are ready to read.</p>}
      {link.step === "failed" && <DialogError>{link.error}</DialogError>}
    </div>
  );
}

/** A computer already set up, after the person chose Add a computer here. */
function OldComputer({ link, formId }: { link: Extract<LinkState, { role: "old" }>; formId: string }) {
  const [code, setCode] = useState("");
  const { confirmLink } = useCryptoStore.getState();
  useEffect(() => {
    if (link.step !== "code") setCode("");
  }, [link.step]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (code.replace(/\D/g, "").length === 10) void confirmLink(code);
  };
  return (
    <div className="dm-keys-steps">
      {link.step === "listening" && (
        <>
          <p className="dialog-text">On your new computer, open Flux and choose Link from another computer.</p>
          <Waiting>Waiting for your new computer</Waiting>
        </>
      )}
      {link.step === "connecting" && <Waiting>Connecting to your new computer</Waiting>}
      {(link.step === "code" || link.step === "sending") && (
        <form id={formId} className="dm-keys-steps" onSubmit={submit}>
          <p className="dialog-text">Your new computer shows a 10-digit code. Type it here to link it.</p>
          <DialogField label="Code from your new computer">
            <Input
              inputMode="numeric"
              autoComplete="off"
              autoFocus
              maxLength={11}
              value={code}
              invalid={!!link.error}
              aria-label="Code from your new computer"
              onChange={(e) => setCode(e.target.value)}
            />
          </DialogField>
          {link.error && <DialogError>{link.error}</DialogError>}
          <p className="dm-keys-note">Nothing is shared unless the code matches the one this computer works out.</p>
        </form>
      )}
      {link.step === "done" && <p className="dialog-text">Your new computer is linked and can read your messages.</p>}
      {link.step === "refused" && (
        <p className="dialog-text">That didn't check out, so nothing was shared. To link a computer, start again on both.</p>
      )}
      {link.step === "failed" && <DialogError>{link.error}</DialogError>}
    </div>
  );
}

/** Linking a computer, on either computer (docs/E2EE.md, "Linking a computer"). */
export function LinkDialog() {
  const link = useCryptoStore((s) => s.link);
  const { cancelLink, startLink } = useCryptoStore.getState();
  const formId = useId();
  const finished = link && (link.step === "done" || link.step === "failed" || link.step === "refused");
  const title = link?.role === "old" ? "Add a computer" : "Link from another computer";

  return (
    <Dialog
      open={!!link}
      onClose={cancelLink}
      size="md"
      title={link?.step === "done" ? "Computer linked" : title}
      footer={link && (finished ? (
        <>
          {link.role === "new" && link.step === "failed" && <Button variant="ghost" onClick={() => void startLink()}>Try again</Button>}
          <Button variant="primary" onClick={cancelLink}>{link.step === "done" ? "Done" : "Close"}</Button>
        </>
      ) : link.role === "old" && (link.step === "code" || link.step === "sending") ? (
        <>
          <Button variant="ghost" onClick={cancelLink}>Cancel</Button>
          <Button type="submit" form={formId} variant="primary" loading={link.step === "sending"}>Link</Button>
        </>
      ) : (
        <Button variant="ghost" onClick={cancelLink}>Cancel</Button>
      ))}
    >
      {link && (link.role === "new" ? <NewComputer link={link} /> : <OldComputer link={link} formId={formId} />)}
    </Dialog>
  );
}
