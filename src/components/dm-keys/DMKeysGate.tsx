import { useEffect, useState, type ReactNode } from "react";
import { Lock, ShieldAlert } from "lucide-react";
import type { DMChannel } from "@/types/shared.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { Button, Dialog } from "@/components/ui/index.js";
import { RecoveryKeyField, unlockError } from "./RecoveryKeyField.js";
import { SafetyCodeDialog } from "./SafetyCodeDialog.js";
import "./dm-keys.css";

/** For someone without their recovery key: link from another computer, or start over. */
export function NoRecoveryKeyDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { startLink, openRecovery } = useCryptoStore.getState();
  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="sm"
      title="No recovery key?"
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="danger" onClick={() => { onClose(); openRecovery({ kind: "start-over" }); }}>Start over</Button>
        </>
      )}
    >
      <div className="dm-keys-steps">
        <p className="dialog-text">
          If you still use Flux on another computer, link this one from it: everything comes across.
        </p>
        <div>
          <Button onClick={() => { onClose(); void startLink(); }}>Link from another computer</Button>
        </div>
        <p className="dialog-text">
          Otherwise, start over with a new encryption key. The people you talk to still have your earlier messages and
          can share them with you again. If you find your recovery key or an old computer later, they come back.
        </p>
      </div>
    </Dialog>
  );
}

/** In place of the composer while this computer can't open the account's keys. */
function UnlockPanel() {
  const [noKey, setNoKey] = useState(false);
  const { unlock, startLink } = useCryptoStore.getState();
  return (
    <div className="dm-keys-unlock">
      <div className="dm-keys-unlock-card">
        <Lock aria-hidden="true" />
        <div className="dm-keys-unlock-body">
          <div>
            <p className="dm-keys-unlock-title">Enter your recovery key to read your messages on this computer</p>
            <p className="dm-keys-unlock-text">It's the 40-digit key Flux asked you to save. Until this computer is unlocked, you can't send messages from it.</p>
          </div>
          <RecoveryKeyField
            action="Unlock"
            onSubmit={async (input) => unlockError(await unlock(input))}
            after={(
              <div className="dm-keys-unlock-more">
                <Button size="sm" variant="ghost" onClick={() => void startLink()}>Link from another computer</Button>
                <Button size="sm" variant="ghost" onClick={() => setNoKey(true)}>I don't have my recovery key</Button>
              </div>
            )}
          />
        </div>
      </div>
      <NoRecoveryKeyDialog open={noKey} onClose={() => setNoKey(false)} />
    </div>
  );
}

/** "Alice's encryption key changed", above the composer, until the person here looks at it. */
function KeyChangeNotice({ other, onCompare }: { other: DMChannel["otherUser"]; onCompare: () => void }) {
  return (
    <div className="dm-keys-notice" role="status">
      <ShieldAlert aria-hidden="true" />
      <span className="dm-keys-notice-text">
        {other.username}'s encryption key changed. That happens when someone starts over or removes a computer.
      </span>
      <Button size="sm" variant="ghost" onClick={() => void useCryptoStore.getState().acknowledge(other.id)}>Got it</Button>
      <Button size="sm" variant="secondary" onClick={onCompare}>Compare codes</Button>
    </div>
  );
}

/**
 * The conversation's key state around its composer: a notice when the other person's key
 * changed, and the unlock panel instead of the composer while this computer is locked.
 */
export function DMKeysGate({ dm, children }: { dm: DMChannel | undefined; children: ReactNode }) {
  const locked = useCryptoStore((s) => s.mode === "locked");
  const changed = useCryptoStore((s) => (dm ? !!s.notices[dm.otherUser.id] : false));
  const mode = useCryptoStore((s) => s.mode);
  // Opened from the notice, it goes on to offer a re-share once the codes match. It lives here,
  // not in the notice, which goes away as soon as the new key is accepted.
  const [comparing, setComparing] = useState(false);

  // Keys the other person re-shared while this computer was away.
  useEffect(() => {
    if (!dm || mode === "starting" || mode === "legacy") return;
    void useCryptoStore.getState().receiveShares(dm.id, dm.otherUser.id).catch(() => {});
  }, [dm, mode]);

  if (!dm) return children;
  return (
    <>
      {changed && !locked && <KeyChangeNotice other={dm.otherUser} onCompare={() => setComparing(true)} />}
      {locked ? <UnlockPanel /> : children}
      <SafetyCodeDialog open={comparing} afterChange={changed} onClose={() => setComparing(false)} dmChannelId={dm.id} other={dm.otherUser} />
    </>
  );
}
