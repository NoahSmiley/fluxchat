import { useEffect, useState } from "react";
import type { AccountDevice } from "@/lib/dm-keys/account.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { Badge, Button } from "@/components/ui/index.js";
import { RemoveAgain, STUCK_TEXT } from "@/components/dm-keys/DMKeysGate.js";
import { PasswordDialog, PasswordField } from "@/components/dm-keys/PasswordField.js";
import { RESET_TEXT } from "@/components/dm-keys/PasswordDialogs.js";
import { SettingsRow, SettingsSection } from "./SettingsSection.js";

function lastSeen(device: AccountDevice): string {
  if (device.current) return "This computer";
  if (!device.lastSeen) return "Not seen yet";
  const when = new Date(device.lastSeen);
  const today = new Date();
  const time = when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (when.toDateString() === today.toDateString()) return `Last seen today at ${time}`;
  return `Last seen ${when.toLocaleDateString(undefined, { day: "numeric", month: "long" })}`;
}

/** "a1b2c3d4..." in groups of four, as "Who can hear this call" shows it. */
const fingerprint = (f: string) => f.match(/.{1,4}/g)?.join(" ") ?? f;

/** The account's computers; removing one is confirmed with the password. */
function Computers() {
  const keysVersion = useCryptoStore((s) => s.keysVersion);
  const [devices, setDevices] = useState<AccountDevice[]>([]);

  useEffect(() => {
    let live = true;
    useCryptoStore.getState().devices().then((d) => live && setDevices(d), () => {});
    return () => {
      live = false;
    };
  }, [keysVersion]);

  const remove = (device: AccountDevice) =>
    useCryptoStore.getState().openChange({ kind: "remove", deviceId: device.id, deviceName: device.name });

  return (
    <SettingsSection label="Computers">
      {devices.map((device) => (
        <SettingsRow
          key={device.id}
          label={<>{device.name}{device.current && <Badge>This computer</Badge>}</>}
          description={(
            <>
              {device.platform} · {device.current ? "Can read your messages" : lastSeen(device)}
              {device.fingerprint && <> · Device key <span className="dm-keys-fingerprint">{fingerprint(device.fingerprint)}</span></>}
            </>
          )}
        >
          {!device.current && <Button variant="ghost" onClick={() => remove(device)}>Remove</Button>}
        </SettingsRow>
      ))}
    </SettingsSection>
  );
}

/** A computer that can't open the account's keys: the password, or, when it didn't open them, starting over. */
function Locked() {
  const stuck = useCryptoStore((s) => s.stuck);
  const needsPassword = useCryptoStore((s) => s.needsPassword);
  const needsCode = useCryptoStore((s) => s.needsCode);
  const choose = needsPassword || needsCode;
  const { enterPassword, openChoosePassword, openChange } = useCryptoStore.getState();
  return (
    <SettingsSection label="Direct messages">
      <SettingsRow
        label="This computer can't read your messages yet"
        description={stuck ? STUCK_TEXT : choose ? "Choose your Athion password to unlock them." : "Enter your Athion password to unlock them."}
        below={choose ? undefined : <PasswordField action="Unlock" onSubmit={enterPassword} />}
      >
        {choose && <Button variant="primary" onClick={openChoosePassword}>Choose a password</Button>}
      </SettingsRow>
      {stuck && (
        <SettingsRow label="Start over" description="A new encryption key for your account. Messages none of your computers has are lost.">
          <Button variant="danger" onClick={() => openChange({ kind: "start-over" })}>Start over</Button>
        </SettingsRow>
      )}
    </SettingsSection>
  );
}

/**
 * Your keys on the server: putting this computer's back on a server gone behind, or removing again
 * a computer whose removal the server lost. Shown while either is needed, alert dismissed or not.
 */
function KeysOnServer() {
  const lost = useCryptoStore((s) => s.lostRemoval);
  const behind = useCryptoStore((s) => s.serverBehind);
  if (lost) {
    return (
      <SettingsRow label={`${lost.name} is back`} description="A computer you removed is in your key backup again, as after your Flux server is restored from a backup. Nothing is sent until you remove it again.">
        <RemoveAgain />
      </SettingsRow>
    );
  }
  if (!behind) return null;
  return (
    <SettingsRow label="Your keys on the server" description="Your Flux server has an older copy of your keys than this computer. Put yours back on it before you reinstall Flux or clear its data here.">
      <Button onClick={useCryptoStore.getState().openRestore}>Put mine back</Button>
    </SettingsRow>
  );
}

/**
 * On a computer that has the messages: the password moves the account's keys to it. Once, from a
 * 0.7 recovery key; and after a reset by email, which leaves new computers nothing to open until
 * a computer that has them gets the new password (this one asks once it learns of the reset; the
 * row below is there for whenever the person wants to make sure).
 */
function OpenOnNewComputers() {
  const onRecoveryKey = useCryptoStore((s) => s.onRecoveryKey);
  const resetByEmail = useCryptoStore((s) => s.resetByEmail);
  const choose = useCryptoStore((s) => s.needsPassword || s.needsCode);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  const { enterPassword, openChoosePassword } = useCryptoStore.getState();
  if (resetByEmail) {
    return (
      <SettingsRow label="Enter your new password" description={RESET_TEXT} below={<PasswordField action="Continue" onSubmit={enterPassword} />} />
    );
  }
  if (onRecoveryKey && choose) {
    return (
      <SettingsRow
        label="Move to your password"
        description="Flux now opens your messages with your Athion password. Choose one on this computer to finish moving."
      >
        <Button variant="primary" onClick={openChoosePassword}>Choose a password</Button>
      </SettingsRow>
    );
  }
  if (onRecoveryKey) {
    return (
      <SettingsRow
        label="Move to your password"
        description="Flux now opens your messages with your Athion password. Enter it once on this computer to finish moving."
        below={<PasswordField action="Continue" onSubmit={enterPassword} />}
      />
    );
  }
  return (
    <>
      <SettingsRow
        label="Let a new computer open your messages"
        description={done
          ? "Done. A new computer opens your messages when you sign in on it with your password."
          : "After your password changes or is reset by email, a new computer can't open your messages until you enter the new password on a computer that has them."}
      >
        <Button onClick={() => setOpen(true)}>Enter password</Button>
      </SettingsRow>
      <PasswordDialog
        open={open}
        onClose={() => setOpen(false)}
        onDone={() => setDone(true)}
        title="Enter your password"
        action="Continue"
      >
        Your current Athion password. Your computers that can't open your messages yet can then open them with it.
      </PasswordDialog>
    </>
  );
}

/** Settings > Privacy: opening the messages with the password, the account's computers, and starting over. */
export function PrivacyTab() {
  const mode = useCryptoStore((s) => s.mode);
  const choose = useCryptoStore((s) => s.needsPassword || s.needsCode);
  const { enterPassword, openChoosePassword } = useCryptoStore.getState();

  if (mode === "locked") return <Locked />;
  if (mode === "legacy" || mode === "starting") {
    return (
      <SettingsSection label="Direct messages">
        <SettingsRow
          label="End-to-end encrypted"
          description={mode === "legacy"
            ? "Your messages are readable on this computer only. Opening them on other computers needs a newer Flux server."
            : "Loading your keys."}
        />
      </SettingsSection>
    );
  }
  if (mode === "unset") {
    return (
      <SettingsSection label="Direct messages">
        <SettingsRow
          label="Read your messages on other computers"
          description={choose
            ? "Your messages are only on this computer. Choose your Athion password, and any computer you sign in on can read them."
            : "Your messages are only on this computer. Enter your Athion password once, and any computer you sign in on can read them."}
          below={choose ? undefined : <PasswordField action="Continue" onSubmit={enterPassword} />}
        >
          {choose && <Button variant="primary" onClick={openChoosePassword}>Choose a password</Button>}
        </SettingsRow>
      </SettingsSection>
    );
  }
  return (
    <>
      <SettingsSection label="Direct messages">
        <OpenOnNewComputers />
        <KeysOnServer />
      </SettingsSection>
      <Computers />
    </>
  );
}
