import { useEffect, useState } from "react";
import type { AccountDevice } from "@/lib/dm-keys/account.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { Badge, Button, Dialog } from "@/components/ui/index.js";
import { NoRecoveryKeyDialog, RemoveAgain } from "@/components/dm-keys/DMKeysGate.js";
import { RecoveryKeyField, unlockError } from "@/components/dm-keys/RecoveryKeyField.js";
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

function Computers() {
  const keysVersion = useCryptoStore((s) => s.keysVersion);
  const [devices, setDevices] = useState<AccountDevice[]>([]);
  const [removing, setRemoving] = useState<AccountDevice | null>(null);

  useEffect(() => {
    let live = true;
    useCryptoStore.getState().devices().then((d) => live && setDevices(d), () => {});
    return () => {
      live = false;
    };
  }, [keysVersion]);

  const remove = (device: AccountDevice) => {
    setRemoving(null);
    useCryptoStore.getState().openRecovery({ kind: "remove", deviceId: device.id, deviceName: device.name });
  };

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
          {!device.current && <Button variant="ghost" onClick={() => setRemoving(device)}>Remove</Button>}
        </SettingsRow>
      ))}
      <SettingsRow
        label="Add a computer"
        description="On the new computer, sign in to Flux and choose Link from another computer. Then type here the code it shows."
      >
        <Button onClick={() => useCryptoStore.getState().listenForLink()}>Add a computer</Button>
      </SettingsRow>
      <Dialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        size="sm"
        title={`Remove ${removing?.name ?? "computer"}?`}
        footer={(
          <>
            <Button variant="ghost" onClick={() => setRemoving(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => removing && remove(removing)}>Continue</Button>
          </>
        )}
      >
        <p className="dialog-text">
          It keeps the messages it already has, but can't read anything new. Your account gets a new encryption key and a
          new recovery key, which you'll save next. The people you talk to are told your key changed.
        </p>
        <p className="dialog-text">
          Removing it signs it out of Flux. If its browser is still signed in to Athion, whoever has it can sign in to Flux
          again (though not read or send your messages): sign out of Athion there if you can, or change your Athion password.
        </p>
      </Dialog>
    </SettingsSection>
  );
}

function OlderKey() {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <>
      <SettingsRow
        label="Older recovery key"
        description={done ? "Added. Messages it opens are readable again." : "If you started over and then found an older recovery key, add it to read the messages from before."}
      >
        <Button onClick={() => setOpen(true)}>Add older key</Button>
      </SettingsRow>
      <Dialog open={open} onClose={() => setOpen(false)} size="md" title="Add an older recovery key">
        <div className="dm-keys-steps">
          <p className="dialog-text">Its keys join your account, so this computer and your others read what it opened.</p>
          <RecoveryKeyField
            action="Add"
            autoFocus
            onSubmit={async (input) => {
              const result = await useCryptoStore.getState().addOlderRecoveryKey(input);
              if (result === "ok") {
                setOpen(false);
                setDone(true);
                return null;
              }
              return result === "format" ? "A recovery key is 40 digits." : "That recovery key doesn't match any of your account's keys.";
            }}
          />
        </div>
      </Dialog>
    </>
  );
}

/**
 * Started over on another computer: this one kept its keys, and its alert said so until dismissed.
 * The new recovery key brings it in from here as from the alert, any time; it takes in only what
 * the account's own computers wrote (docs/E2EE.md, "Trusting a version").
 */
function NewRecoveryKey() {
  const [open, setOpen] = useState(false);
  const { unlock } = useCryptoStore.getState();
  return (
    <>
      <SettingsRow
        label="Started over on another computer?"
        description="Enter the new recovery key, and this computer takes your account's new key."
      >
        <Button onClick={() => setOpen(true)}>Enter recovery key</Button>
      </SettingsRow>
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
    </>
  );
}

function Locked() {
  const [noKey, setNoKey] = useState(false);
  const { unlock, startLink } = useCryptoStore.getState();
  return (
    <SettingsSection label="Direct messages">
      <SettingsRow
        label="This computer can't read your messages yet"
        description="Enter your recovery key, or link this computer from another one where you use Flux."
        below={<RecoveryKeyField action="Unlock" onSubmit={async (input) => unlockError(await unlock(input))} />}
      />
      <SettingsRow label="Link from another computer" description="Everything comes across from a computer you already use.">
        <Button onClick={() => void startLink()}>Link</Button>
      </SettingsRow>
      <SettingsRow label="Start over" description="If you have no recovery key and no other computer: a new encryption key for your account.">
        <Button variant="danger" onClick={() => setNoKey(true)}>Start over</Button>
      </SettingsRow>
      <NoRecoveryKeyDialog open={noKey} onClose={() => setNoKey(false)} />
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

/** Settings > Privacy: the recovery key, the account's computers, and starting over. */
export function PrivacyTab() {
  const mode = useCryptoStore((s) => s.mode);
  const { openRecovery } = useCryptoStore.getState();

  if (mode === "locked") return <Locked />;
  if (mode === "legacy" || mode === "starting") {
    return (
      <SettingsSection label="Direct messages">
        <SettingsRow
          label="End-to-end encrypted"
          description={mode === "legacy"
            ? "Your messages are readable on this computer only. Recovery keys need a newer Flux server."
            : "Loading your keys."}
        />
      </SettingsSection>
    );
  }
  return (
    <>
      <SettingsSection label="Direct messages">
        {mode === "unset" ? (
          <SettingsRow
            label="Recovery key"
            description="Save a recovery key to read your messages on a new computer, or after Flux's data is cleared."
          >
            <Button variant="primary" onClick={() => openRecovery({ kind: "setup" })}>Save recovery key</Button>
          </SettingsRow>
        ) : (
          <>
            <SettingsRow
              label="Recovery key"
              description="Saved. It unlocks your messages on a new computer. Lost it? Make a new one; the old one stops working."
            >
              <Button onClick={() => openRecovery({ kind: "replace" })}>Make a new one</Button>
            </SettingsRow>
            <KeysOnServer />
            <OlderKey />
            <NewRecoveryKey />
          </>
        )}
      </SettingsSection>
      {mode === "ready" && <Computers />}
    </>
  );
}
