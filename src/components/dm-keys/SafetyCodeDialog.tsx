import { useEffect, useState } from "react";
import { useCryptoStore } from "@/stores/crypto.js";
import { Button, Dialog, Spinner } from "@/components/ui/index.js";
import { CallCode } from "@/components/voice/CallSecurity.js";
import { DialogError } from "@/components/modals/DialogField.js";
import "./dm-keys.css";

/**
 * The conversation's safety code, to read to the other person. After their key changed
 * (`afterChange`): once the codes match, the new key is accepted, then sharing the earlier
 * messages with them is offered.
 */
export function SafetyCodeDialog({ open, afterChange, onClose, dmChannelId, other }: {
  open: boolean;
  afterChange: boolean;
  onClose: () => void;
  dmChannelId: string;
  other: { id: string; username: string };
}) {
  const [code, setCode] = useState<string | null>(null);
  const [step, setStep] = useState<"compare" | "share" | "shared">("compare");
  const [sharing, setSharing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setStep("compare");
    setError(null);
    useCryptoStore.getState().safetyCode(other.id).then((c) => live && setCode(c), () => live && setCode(null));
    return () => {
      live = false;
    };
  }, [open, other.id]);

  const match = async () => {
    // Decided before accepting the key, which ends the notice that `afterChange` comes from.
    const offerShare = afterChange;
    await useCryptoStore.getState().acknowledge(other.id);
    if (offerShare) setStep("share");
    else onClose();
  };
  const share = async () => {
    setSharing(true);
    setError(null);
    try {
      await useCryptoStore.getState().reshare(dmChannelId, other.id);
      setStep("shared");
    } catch {
      setError("The messages couldn't be shared. Try again.");
    }
    setSharing(false);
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
          <Button variant="primary" onClick={match} disabled={!code}>The codes match</Button>
        </>
      ) : step === "share" ? (
        <>
          <Button variant="ghost" onClick={onClose}>Not now</Button>
          <Button variant="primary" onClick={share} loading={sharing}>Share</Button>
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
            {code ? <CallCode code={code} label="Safety code" /> : <Spinner size={16} label="Working out the code" />}
          </div>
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
