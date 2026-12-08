import { useEffect, useState, type ReactNode } from "react";
import { Lock, ShieldAlert } from "lucide-react";
import type { DMChannel } from "@/types/shared.js";
import type { KeyNotice } from "@/lib/dm-keys/account.js";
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
          Otherwise, start over with a new encryption key. Flux signs you out everywhere else. The people you talk to
          still have your earlier messages and can share them with you again. If you find your recovery key or an old
          computer later, they come back.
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

/**
 * "Alice's encryption key changed", in place of the composer: nothing is sent to her until the
 * person here accepts the new key, after comparing codes or not. Accepting takes the key this
 * notice shows, and no later one.
 */
function KeyChangeNotice({ other, notice, onCompare }: { other: DMChannel["otherUser"]; notice: KeyNotice; onCompare: () => void }) {
  return (
    <div className="dm-keys-notice" role="status">
      <ShieldAlert aria-hidden="true" />
      <span className="dm-keys-notice-text">
        {notice.back
          ? `${other.username}'s encryption key changed, then changed back. To send again, compare codes with ${other.username}, or keep the key you had.`
          : `${other.username}'s encryption key changed. That happens when someone starts over or removes a computer. To send again, compare codes with ${other.username}, or accept the new key.`}
      </span>
      <Button size="sm" variant="ghost" onClick={() => void useCryptoStore.getState().acknowledge(other.id, notice.contact.keyId)}>
        {notice.back ? "Keep this key" : "Accept new key"}
      </Button>
      <Button size="sm" variant="secondary" onClick={onCompare}>Compare codes</Button>
    </div>
  );
}

/** A message that claimed to be theirs opened only with a key never seen for them: it wasn't shown. */
function UnknownKeyNotice({ other, notice }: { other: DMChannel["otherUser"]; notice: KeyNotice }) {
  return (
    <div className="dm-keys-notice" role="status">
      <ShieldAlert aria-hidden="true" />
      <span className="dm-keys-notice-text">
        A message said to be from {other.username} was sealed with a key {other.username} hasn't used, so Flux didn't
        show it. Someone may be pretending to be them.
      </span>
      <Button size="sm" variant="ghost" onClick={() => void useCryptoStore.getState().acknowledge(other.id, notice.contact.keyId)}>
        Got it
      </Button>
    </div>
  );
}

/** Computers that joined the account since this one last looked. */
function JoinedNotice({ joined }: { joined: { id: string; name: string }[] }) {
  const names = joined.map((d) => d.name).join(", ");
  return (
    <div className="dm-keys-notice" role="status">
      <ShieldAlert aria-hidden="true" />
      <span className="dm-keys-notice-text">
        {joined.length === 1 ? `A computer was added to your account: ${names}.` : `Computers were added to your account: ${names}.`}{" "}
        If you don't know {joined.length === 1 ? "it" : "them"}, remove {joined.length === 1 ? "it" : "them"} in Settings, Privacy.
      </span>
      <Button size="sm" variant="ghost" onClick={() => useCryptoStore.getState().dismissJoined()}>Got it</Button>
    </div>
  );
}

/** Removes again a computer whose removal the server lost: the removal's own dialog, approval and all. */
export function RemoveAgain() {
  const lost = useCryptoStore((s) => s.lostRemoval);
  if (!lost) return null;
  const open = () => useCryptoStore.getState().openRecovery({ kind: "remove", deviceId: lost.id, deviceName: lost.name });
  return <Button size="sm" variant="secondary" onClick={open}>Remove {lost.name} again</Button>;
}

const ALERTS = {
  tampered: "Your key backup changed in a way your computers never change it: it tried to add a computer, change one's keys, or leave this one out. This computer kept its keys. Check your computers in Settings, Privacy, and remove any you don't have.",
  "untrusted-backup": "Your key backup changed in a way this computer couldn't check, so it kept its keys. If you started over on another computer, enter your new recovery key here before you reinstall Flux or clear its data: until then some of your keys may be only on this computer.",
  "server-behind": "Your Flux server has an older copy of your keys than this computer, as when it's restored from a backup. Put yours back on it before you reinstall Flux or clear its data here: until then some of your keys are only on this computer.",
  "removal-lost": "A computer you removed is back in your key backup, as when your Flux server is restored from a backup. Remove it again.",
};

/**
 * What still needs the person once its alert is dismissed: removing again a computer whose removal
 * the server lost (nothing is sent until then), or putting this computer's keys back on a server
 * gone behind. No Got it: it goes when it is done. Settings, Privacy offers the same.
 */
function PendingKeyAction() {
  const alert = useCryptoStore((s) => s.alert);
  const lost = useCryptoStore((s) => s.lostRemoval);
  const behind = useCryptoStore((s) => s.serverBehind);
  if (lost && alert !== "removal-lost") {
    return (
      <div className="dm-keys-notice" role="status">
        <ShieldAlert aria-hidden="true" />
        <span className="dm-keys-notice-text">{lost.name}, which you removed, is back in your key backup: nothing is sent until you remove it again.</span>
        <RemoveAgain />
      </div>
    );
  }
  if (behind && !lost && alert !== "server-behind") {
    return (
      <div className="dm-keys-notice" role="status">
        <ShieldAlert aria-hidden="true" />
        <span className="dm-keys-notice-text">Your Flux server still has an older copy of your keys. Put yours back before you reinstall Flux here.</span>
        <Button size="sm" variant="secondary" onClick={useCryptoStore.getState().openRestore}>Put mine back</Button>
      </div>
    );
  }
  return null;
}

/**
 * After a removal: the computers that joined while the removed one was in (a stolen computer can
 * link one of the thief's), for the person to remove too.
 */
function JoinedWhileNotice({ removed, devices }: { removed: string; devices: { id: string; name: string }[] }) {
  const names = devices.map((d) => d.name).join(", ");
  const one = devices.length === 1;
  return (
    <div className="dm-keys-notice" role="status">
      <ShieldAlert aria-hidden="true" />
      <span className="dm-keys-notice-text">
        While {removed} was in your account, {one ? "this computer" : "these computers"} joined: {names}. If you don't
        know {one ? "it" : "them"}, remove {one ? "it" : "them"} too in Settings, Privacy.
      </span>
      <Button size="sm" variant="ghost" onClick={() => useCryptoStore.getState().dismissJoinedWhile()}>Got it</Button>
    </div>
  );
}

/**
 * A newer version of the key backup this computer couldn't trust, or one that tried to add a
 * computer, change one's keys or leave this one out: it kept its keys. Or a server that has gone
 * behind this computer's version: it offers to put it back.
 */
function BackupAlert({ kind }: { kind: keyof typeof ALERTS }) {
  const [open, setOpen] = useState(false);
  const { unlock, openRestore } = useCryptoStore.getState();
  return (
    <div className="dm-keys-notice" role="status">
      <ShieldAlert aria-hidden="true" />
      <span className="dm-keys-notice-text">{ALERTS[kind]}</span>
      <Button size="sm" variant="ghost" onClick={() => useCryptoStore.getState().dismissAlert()}>Got it</Button>
      {kind === "untrusted-backup" && <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>Enter recovery key</Button>}
      {kind === "server-behind" && <Button size="sm" variant="secondary" onClick={openRestore}>Put mine back</Button>}
      {kind === "removal-lost" && <RemoveAgain />}
      <Dialog open={open} onClose={() => setOpen(false)} size="md" title="Enter your recovery key">
        <div className="dm-keys-steps">
          <RecoveryKeyField
            action="Unlock"
            autoFocus
            onSubmit={async (input) => {
              const error = unlockError(await unlock(input));
              if (!error) setOpen(false);
              return error;
            }}
          />
        </div>
      </Dialog>
    </div>
  );
}

/**
 * The conversation's key state around its composer: a notice when the other person's key
 * changed, and the unlock panel instead of the composer while this computer is locked.
 */
export function DMKeysGate({ dm, children }: { dm: DMChannel | undefined; children: ReactNode }) {
  const locked = useCryptoStore((s) => s.mode === "locked");
  const notice = useCryptoStore((s) => (dm ? s.notices[dm.otherUser.id] : undefined));
  const alert = useCryptoStore((s) => s.alert);
  const joined = useCryptoStore((s) => s.joined);
  const joinedWhile = useCryptoStore((s) => s.joinedWhile);
  const changed = notice?.kind === "changed";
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
      {alert && !locked && <BackupAlert kind={alert} />}
      {!locked && <PendingKeyAction />}
      {joined.length > 0 && !locked && <JoinedNotice joined={joined} />}
      {joinedWhile && !locked && <JoinedWhileNotice removed={joinedWhile.removed} devices={joinedWhile.devices} />}
      {notice?.kind === "unknown-key" && !locked && <UnknownKeyNotice other={dm.otherUser} notice={notice} />}
      {locked ? <UnlockPanel /> : changed ? <KeyChangeNotice other={dm.otherUser} notice={notice} onCompare={() => setComparing(true)} /> : children}
      <SafetyCodeDialog open={comparing} afterChange={changed} onClose={() => setComparing(false)} dmChannelId={dm.id} other={dm.otherUser} />
    </>
  );
}
