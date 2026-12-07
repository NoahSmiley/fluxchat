import { useEffect, useState } from "react";
import { useCryptoStore } from "@/stores/crypto.js";
import { Badge, Button, Dialog, Spinner } from "@/components/ui/index.js";
import { CallCode } from "@/components/voice/CallSecurity.js";
import { DialogError } from "@/components/modals/DialogField.js";
import "./dm-keys.css";

type Shown = { code: string; keyId: string; verified: boolean };

/**
 * The conversation's safety code, to read to the other person. "The codes match" accepts the
 * key this code was worked out from, and no other: if their key changes while this is open, the
 * new one waits for its own code. After their key changed (`afterChange`), sharing the earlier
 * messages with them is offered next, sealed to that same key.
 */
export function SafetyCodeDialog({ open, afterChange, onClose, dmChannelId, other }: {
  open: boolean;
  afterChange: boolean;
  onClose: () => void;
  dmChannelId: string;
  other: { id: string; username: string };
}) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [step, setStep] = useState<"compare" | "share" | "shared">("compare");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setStep("compare");
    setError(null);
    setShown(null);
    useCryptoStore.getState().safetyCodeFor(other.id).then((c) => live && setShown(c), () => live && setShown(null));
    return () => {
      live = false;
    };
  }, [open, other.id]);

  const match = async () => {
    if (!shown) return;
    // Decided before accepting the key, which ends the notice that `afterChange` comes from.
    const offerShare = afterChange;
    if (!(await useCryptoStore.getState().acknowledge(other.id, shown.keyId, true))) {
      setError(`${other.username}'s key changed again while this was open. Close this and compare the new code.`);
      return;
    }
    if (offerShare) setStep("share");
    else onClose();
  };
  const share = async () => {
    if (!shown) return;
    setBusy(true);
    setError(null);
    try {
      await useCryptoStore.getState().reshare(dmChannelId, other.id, shown.keyId);
      setStep("shared");
    } catch {
      setError("The messages couldn't be shared. Try again.");
    }
    setBusy(false);
  };

  const name = other.username;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="md"
      title={step === "compare" ? `Compare codes with ${name}` : step === "share" ? "Share earlier messages?" : "Messages shared"}
      footer={step === "compare" ? (
        <>
          <Button variant="ghost" onClick={onClose}>Close</Button>
          <Button variant="primary" onClick={match} disabled={!shown}>The codes match</Button>
        </>
      ) : step === "share" ? (
        <>
          <Button variant="ghost" onClick={onClose}>Not now</Button>
          <Button variant="primary" onClick={share} loading={busy}>Share</Button>
        </>
      ) : (
        <Button variant="primary" onClick={onClose}>Done</Button>
      )}
    >
      {step === "compare" && (
        <div className="dm-keys-steps">
          <p className="dialog-text">
            Read these numbers to each other, in person or on a call. If {name} sees the same code, your messages are
            only between the two of you.
          </p>
          <div className="dm-keys-code">
            {shown ? <CallCode code={shown.code} label="Safety code" /> : <Spinner size={16} label="Working out the code" />}
          </div>
          {shown?.verified && (
            <p className="dm-keys-note"><Badge tone="accent">Verified</Badge> You compared this code with {name} before.</p>
          )}
          {error && <DialogError>{error}</DialogError>}
          <p className="dm-keys-note">
            If the codes are different, someone may be reading along. Don't send anything private, and check with{" "}
            {name} another way.
          </p>
        </div>
      )}
      {step === "share" && (
        <div className="dm-keys-steps">
          <p className="dialog-text">
            If {name} started over, they can't read the messages you sent each other before. This computer can share them
            again, encrypted so only {name} can read them.
          </p>
          {error && <DialogError>{error}</DialogError>}
        </div>
      )}
      {step === "shared" && (
        <p className="dialog-text">{name} can read your earlier messages again once Flux is open on their computer.</p>
      )}
    </Dialog>
  );
}
