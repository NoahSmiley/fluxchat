import { useCryptoStore, type LinkState } from "@/stores/crypto.js";
import { Button, Dialog, Spinner } from "@/components/ui/index.js";
import { CallCode } from "@/components/voice/CallSecurity.js";
import { DialogError } from "@/components/modals/DialogField.js";
import "./dm-keys.css";

function Waiting({ children }: { children: string }) {
  return (
    <p className="dm-keys-waiting">
      <Spinner size={14} label={children} />
      {children}
    </p>
  );
}

/** The new computer's side: ask, show the code, wait for the other computer. */
function NewComputer({ link }: { link: Extract<LinkState, { role: "new" }> }) {
  return (
    <div className="dm-keys-steps">
      {link.step === "waiting" && (
        <>
          <p className="dialog-text">
            Open Flux on a computer where you can read your messages. A request to link this computer appears there.
          </p>
          <Waiting>Waiting for your other computer</Waiting>
        </>
      )}
      {link.step === "code" && link.code && (
        <>
          <p className="dialog-text">Check that your other computer shows this code, then choose Link there.</p>
          <div className="dm-keys-code"><CallCode code={link.code} label="Linking code" /></div>
          <Waiting>Waiting for you to confirm on your other computer</Waiting>
        </>
      )}
      {link.step === "done" && <p className="dialog-text">This computer is linked. Your messages are ready to read.</p>}
      {link.step === "failed" && <DialogError>{link.error}</DialogError>}
    </div>
  );
}

/** A computer already set up: someone asks to link a new one. */
function OldComputer({ link }: { link: Extract<LinkState, { role: "old" }> }) {
  const name = link.name || "A computer";
  return (
    <div className="dm-keys-steps">
      {link.step === "checking" && (
        <>
          <p className="dialog-text">{name} ({link.platform}) is asking to read your messages.</p>
          <Waiting>Getting the code</Waiting>
        </>
      )}
      {(link.step === "code" || link.step === "sending") && link.code && (
        <>
          <p className="dialog-text">
            {name} ({link.platform}) is asking to read your messages. Link it only if it's your computer and it shows
            this code:
          </p>
          <div className="dm-keys-code"><CallCode code={link.code} label="Linking code" /></div>
          <p className="dm-keys-note">If you didn't just ask for this, choose Not mine: someone else may be signed in to your account.</p>
        </>
      )}
      {link.step === "done" && <p className="dialog-text">{name} is linked and can read your messages.</p>}
      {link.step === "refused" && (
        <p className="dialog-text">
          This request didn't check out, so nothing was shared. If you were linking a computer, try again from it.
        </p>
      )}
      {link.step === "failed" && <DialogError>{link.error}</DialogError>}
    </div>
  );
}

/** Linking a computer, on either computer (docs/E2EE.md, "Linking a computer"). */
export function LinkDialog() {
  const link = useCryptoStore((s) => s.link);
  const { cancelLink, confirmLink, startLink } = useCryptoStore.getState();
  const finished = link && (link.step === "done" || link.step === "failed" || link.step === "refused");
  const title = link?.role === "old" ? "Link a new computer?" : "Link from another computer";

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
      ) : link.role === "old" ? (
        <>
          <Button variant="ghost" onClick={cancelLink}>Not mine</Button>
          <Button variant="primary" onClick={() => void confirmLink()} disabled={link.step !== "code"} loading={link.step === "sending"}>Link</Button>
        </>
      ) : (
        <Button variant="ghost" onClick={cancelLink}>Cancel</Button>
      ))}
    >
      {link && (link.role === "new" ? <NewComputer link={link} /> : <OldComputer link={link} />)}
    </Dialog>
  );
}
