import { useEffect, useState, type ReactNode } from "react";
import { KeyRound, Lock, ShieldAlert } from "lucide-react";
import type { DMChannel } from "@/types/shared.js";
import type { KeyNotice } from "@/lib/dm-keys/account.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { Button, Spinner } from "@/components/ui/index.js";
import { CODE_TEXT, CodeField, PasswordDialog, PasswordField } from "./PasswordField.js";
import { RESET_TEXT } from "./PasswordDialogs.js";
import { SafetyCodeDialog } from "./SafetyCodeDialog.js";
import "./dm-keys.css";

/**
 * Locked, and the password didn't open the account's keys here: the account has no vault yet, or
 * one no computer has moved its keys to (a 0.7 recovery key, a reset by email). A computer that
 * still has them moves them when the password is entered there.
 */
export const STUCK_TEXT = "Your messages can be opened on a computer that still has them: open Flux there and enter your password when it "
  + "asks (or in Settings, Privacy), then unlock here again. Or start over here: messages none of your computers has are lost.";

const startOver = () => useCryptoStore.getState().openChange({ kind: "start-over" });

/** In place of the composer while this computer can't open the account's keys. */
function LockedPanel() {
  const finishing = useCryptoStore((s) => s.finishing);
  const needsPassword = useCryptoStore((s) => s.needsPassword);
  const needsCode = useCryptoStore((s) => s.needsCode);
  const stuck = useCryptoStore((s) => s.stuck);
  const { enterPassword, openChoosePassword } = useCryptoStore.getState();
  let body: ReactNode;
  if (finishing) {
    body = (
      <p className="dm-keys-waiting">
        <Spinner size={14} label="Opening your messages" />
        Opening your messages
      </p>
    );
  } else if (needsPassword) {
    body = (
      <>
        <div>
          <p className="dm-keys-unlock-title">Choose a password to read your messages on this computer</p>
          <p className="dm-keys-unlock-text">Your Athion password opens your messages on any computer you sign in on. Until then, you can't send messages from this one.</p>
        </div>
        <div><Button variant="primary" onClick={openChoosePassword}>Choose a password</Button></div>
      </>
    );
  } else if (needsCode) {
    // No password, and nothing on this computer to choose one with (joined with a code in 0.7):
    // the setup code they were sent, then the password.
    body = (
      <>
        <div>
          <p className="dm-keys-unlock-title">Choose a password to read your messages</p>
          <p className="dm-keys-unlock-text">{CODE_TEXT}</p>
        </div>
        <CodeField />
      </>
    );
  } else {
    body = (
      <>
        <div>
          <p className="dm-keys-unlock-title">Enter your password to unlock your messages</p>
          <p className="dm-keys-unlock-text">
            {stuck ? STUCK_TEXT : "Your Athion password. Until this computer is unlocked, you can't send messages from it."}
          </p>
        </div>
        <PasswordField
          action="Unlock"
          onSubmit={enterPassword}
          after={stuck && (
            <div className="dm-keys-unlock-more">
              <Button size="sm" variant="ghost" onClick={startOver}>Start over</Button>
            </div>
          )}
        />
      </>
    );
  }
  return (
    <div className="dm-keys-unlock">
      <div className="dm-keys-unlock-card">
        <Lock aria-hidden="true" />
        <div className="dm-keys-unlock-body" aria-live="polite">{body}</div>
      </div>
    </div>
  );
}

/**
 * Above the composer on a computer that reads its messages but hasn't had the password yet: an
 * account not set up (signed in before passwords), one whose keys still open with a 0.7 recovery
 * key, or one whose password was changed or reset since. Entering it once sets up, or moves the keys
 * to it. Later puts it off until the app starts again.
 */
function PasswordNotice() {
  const mode = useCryptoStore((s) => s.mode);
  const onRecoveryKey = useCryptoStore((s) => s.onRecoveryKey);
  const resetByEmail = useCryptoStore((s) => s.resetByEmail);
  const needsPassword = useCryptoStore((s) => s.needsPassword);
  const needsCode = useCryptoStore((s) => s.needsCode);
  const later = useCryptoStore((s) => s.askLater);
  // Just signed in with the password: it is setting up or moving with it already.
  const finishing = useCryptoStore((s) => s.finishing);
  const [open, setOpen] = useState(false);
  const setUp = mode === "unset";
  const reset = mode === "ready" && resetByEmail;
  if (later || finishing || !(setUp || reset || (mode === "ready" && onRecoveryKey))) return null;
  const { openChoosePassword, later: putOff } = useCryptoStore.getState();
  // No password yet: one is chosen (with the setup code first, when this computer has nothing to choose it with).
  const choose = !reset && (needsPassword || needsCode);
  const text = setUp
    ? choose
      ? "Your messages are only on this computer. Choose a password, and any computer you sign in on can read them."
      : "Your messages are only on this computer. Enter your password once, and any computer you sign in on can read them."
    : reset
      ? "Your password changed. Enter the new one on this computer so your other computers can open your messages."
      : choose
        ? "Flux now opens your messages with your Athion password. Choose one on this computer to finish moving."
        : "Flux now opens your messages with your Athion password. Enter it once on this computer to finish moving.";
  return (
    <div className="dm-keys-notice" role="status">
      <KeyRound aria-hidden="true" />
      <span className="dm-keys-notice-text">{text}</span>
      <Button size="sm" variant="ghost" onClick={putOff}>Later</Button>
      {choose
        ? <Button size="sm" variant="secondary" onClick={openChoosePassword}>Choose a password</Button>
        : <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>Enter password</Button>}
      <PasswordDialog open={open} onClose={() => setOpen(false)} title="Enter your password" action="Continue">
        {setUp
          ? "It's your Athion password. With it, any computer you sign in on can read your messages."
          : reset
            ? RESET_TEXT
            : "It's your Athion password. Your messages then open with it on a new computer, in place of your recovery key."}
      </PasswordDialog>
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

/** Removes again a computer whose removal the server lost: the removal's own dialog, password and all. */
export function RemoveAgain() {
  const lost = useCryptoStore((s) => s.lostRemoval);
  if (!lost) return null;
  const open = () => useCryptoStore.getState().openChange({ kind: "remove", deviceId: lost.id, deviceName: lost.name });
  return <Button size="sm" variant="secondary" onClick={open}>Remove {lost.name} again</Button>;
}

const ALERTS = {
  tampered: "Your key backup changed in a way your computers never change it: it tried to add a computer, change one's keys, or leave this one out. This computer kept its keys. Check your computers in Settings, Privacy, and remove any you don't have.",
  "untrusted-backup": "Your key backup changed in a way this computer couldn't check, so it kept its keys. If you started over on another computer, enter your password here before you reinstall Flux or clear its data: until then some of your keys may be only on this computer.",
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
 * add one of the thief's), for the person to remove too.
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
 * behind this computer's version: it offers to put it back. Another computer having started
 * over is taken in with the password.
 */
function BackupAlert({ kind }: { kind: keyof typeof ALERTS }) {
  const [open, setOpen] = useState(false);
  const { openRestore } = useCryptoStore.getState();
  return (
    <div className="dm-keys-notice" role="status">
      <ShieldAlert aria-hidden="true" />
      <span className="dm-keys-notice-text">{ALERTS[kind]}</span>
      <Button size="sm" variant="ghost" onClick={() => useCryptoStore.getState().dismissAlert()}>Got it</Button>
      {kind === "untrusted-backup" && <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>Enter password</Button>}
      {kind === "server-behind" && <Button size="sm" variant="secondary" onClick={openRestore}>Put mine back</Button>}
      {kind === "removal-lost" && <RemoveAgain />}
      <PasswordDialog open={open} onClose={() => setOpen(false)} title="Enter your password" action="Continue">
        If you started over on another computer, this computer takes your account's new key.
      </PasswordDialog>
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
      {!locked && <PasswordNotice />}
      {joined.length > 0 && !locked && <JoinedNotice joined={joined} />}
      {joinedWhile && !locked && <JoinedWhileNotice removed={joinedWhile.removed} devices={joinedWhile.devices} />}
      {notice?.kind === "unknown-key" && !locked && <UnknownKeyNotice other={dm.otherUser} notice={notice} />}
      {locked ? <LockedPanel /> : changed ? <KeyChangeNotice other={dm.otherUser} notice={notice} onCompare={() => setComparing(true)} /> : children}
      <SafetyCodeDialog open={comparing} afterChange={changed} onClose={() => setComparing(false)} dmChannelId={dm.id} other={dm.otherUser} />
    </>
  );
}
