import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Lock, LockOpen, ShieldAlert } from "lucide-react";
import { Button, Popover, Spinner } from "@/components/ui/index.js";
import type { E2EEStatus } from "@/lib/e2ee/call.js";
import type { HolderFlag } from "@/lib/e2ee/hidden-holders.js";
import type { NewDeviceKey } from "@/lib/e2ee/known-keys.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { HeaderReadout } from "./HeaderReadout.js";

/** "a1b2c3…" as groups of four. */
function formatFingerprint(fingerprint: string): string {
  return fingerprint.match(/.{1,4}/g)?.join(" ") ?? fingerprint;
}

/** What the call's encryption needs the people in the call to know, worked out from the store. */
export interface CallSecurityModel {
  status: E2EEStatus;
  selfId: string | null;
  /** Display names by user id, for the people the call shows. */
  names: ReadonlyMap<string, string>;
  /**
   * Held (or hold) the keys without being among the people the call shows: the server added a
   * listener. Latched until acknowledged (lib/e2ee/hidden-holders.ts).
   */
  hidden: string[];
  /** In the call's keys more than once. Latched the same way. */
  duplicated: string[];
  /** Shown in the call but not holding keys yet. */
  securing: string[];
  /** Whose frames this client can't decrypt. */
  unreadable: string[];
  newKeys: NewDeviceKey[];
}

export function callSecurityModel(
  status: E2EEStatus,
  selfId: string | null,
  shown: readonly { userId: string; username: string }[],
  unreadable: ReadonlySet<string>,
  newKeys: NewDeviceKey[],
  flags: readonly HolderFlag[] = [],
): CallSecurityModel {
  const names = new Map(shown.map((p) => [p.userId, p.username]));
  const holders = new Set(status.roster.map((m) => m.userId));
  // Until this client has the roster, nobody is "securing": it is the one securing.
  const known = status.epoch !== null;
  return {
    status,
    selfId,
    names,
    hidden: flags.filter((f) => f.reason === "hidden").map((f) => f.userId),
    duplicated: flags.filter((f) => f.reason === "duplicate").map((f) => f.userId),
    securing: known ? shown.map((p) => p.userId).filter((id) => !holders.has(id)) : [],
    // Someone without keys yet is "securing"; only a key holder we can't decrypt is a problem.
    unreadable: [...unreadable].filter((id) => id !== selfId && holders.has(id)),
    newKeys,
  };
}

function nameOf(model: CallSecurityModel, userId: string): string {
  return model.names.get(userId) ?? `Unknown user ${userId.slice(0, 8)}`;
}

function listNames(model: CallSecurityModel, ids: string[]): string {
  const names = ids.map((id) => nameOf(model, id));
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

type Look = "encrypted" | "securing" | "failed" | "warning";

function lookOf(model: CallSecurityModel): Look {
  if (model.status.state === "failed") return "failed";
  if (model.hidden.length > 0 || model.duplicated.length > 0 || model.unreadable.length > 0) return "warning";
  return model.status.state;
}

const TRIGGER_LABEL: Record<Look, string> = {
  encrypted: "Encrypted",
  securing: "Securing",
  failed: "Not encrypted",
  warning: "Check encryption",
};

const HEADLINE: Record<Look, string> = {
  encrypted: "End-to-end encrypted",
  securing: "Securing the call",
  failed: "Not encrypted",
  warning: "End-to-end encrypted, with a problem",
};

function TriggerIcon({ look }: { look: Look }) {
  if (look === "securing") return <Spinner size={12} label="Securing the call" />;
  if (look === "failed") return <LockOpen className="call-security-icon" aria-hidden="true" />;
  if (look === "warning") return <ShieldAlert className="call-security-icon" aria-hidden="true" />;
  return <Lock className="call-security-icon" aria-hidden="true" />;
}

/**
 * A code people read to each other, in lines of `perLine` groups so each reads aloud in a breath:
 * the call code is two lines of three. DM safety codes use it too.
 */
export function CallCode({ code, label = "Call code", perLine = 3 }: { code: string; label?: string; perLine?: number }) {
  const groups = code.split(" ");
  const lines: string[] = [];
  for (let i = 0; i < groups.length; i += perLine) lines.push(groups.slice(i, i + perLine).join(" "));
  return (
    <div className="call-security-code" aria-label={`${label} ${groups.join(", ")}`}>
      {lines.map((line, i) => <span key={i}>{line}</span>)}
    </div>
  );
}

function CallSecurityDetails({ model, onDismissNewKeys, onAcknowledgeFlags }: {
  model: CallSecurityModel;
  onDismissNewKeys: () => void;
  onAcknowledgeFlags: () => void;
}) {
  const { status, selfId } = model;
  const look = lookOf(model);
  const roster = [...status.roster].sort((a, b) => (a.userId === selfId ? -1 : b.userId === selfId ? 1 : nameOf(model, a.userId).localeCompare(nameOf(model, b.userId))));

  return (
    <div className="call-security-details">
      <div className="call-security-head" data-look={look}>
        <TriggerIcon look={look} />
        <span className="call-security-headline">{HEADLINE[look]}</span>
      </div>

      {look === "failed" ? (
        <p className="call-security-text">
          The keys for this call couldn't be set up, so you can't hear anyone and nobody can hear you. Leave
          the call and join again.
        </p>
      ) : look === "securing" ? (
        <p className="call-security-text">Setting up this call's keys. You'll hear and be heard in a moment.</p>
      ) : (
        <p className="call-security-text">
          Only the people below hold this call's keys. The server passes the audio and screen share along
          but can't hear or see them.
        </p>
      )}

      {model.hidden.length > 0 && (
        <p className="call-security-alert" role="alert">
          {listNames(model, model.hidden)} {model.hidden.length === 1 ? "has" : "have"} held this call's keys
          without being shown in the call. Someone may be listening in.
        </p>
      )}
      {model.duplicated.length > 0 && (
        <p className="call-security-alert" role="alert">
          {listNames(model, model.duplicated)} {model.duplicated.length === 1 ? "is" : "are"} in this call's keys
          more than once: on another device, or someone posing as them.
        </p>
      )}
      {(model.hidden.length > 0 || model.duplicated.length > 0) && (
        <Button size="sm" variant="secondary" onClick={onAcknowledgeFlags}>Got it</Button>
      )}
      {model.unreadable.length > 0 && (
        <p className="call-security-alert" role="alert">
          {listNames(model, model.unreadable)}: audio can't be decrypted right now.
        </p>
      )}

      {status.callCode && (
        <section className="call-security-section">
          <h3 className="type-2xs call-security-label">Call code</h3>
          <CallCode code={status.callCode} />
          <p className="call-security-note">
            Everyone in the call sees the same code. If someone reads you a different one, somebody is between
            you. It changes when people join or leave.
          </p>
        </section>
      )}

      {roster.length > 0 && (
        <section className="call-security-section">
          <h3 className="type-2xs call-security-label">Who can hear this call</h3>
          <ul className="call-security-roster">
            {roster.map((member) => (
              <li key={member.userId} className="call-security-member" data-hidden={model.hidden.includes(member.userId) || undefined}>
                <span className="call-security-name">
                  {nameOf(model, member.userId)}
                  {member.userId === selfId && <span className="call-security-you"> (you)</span>}
                </span>
                <span className="call-security-fingerprint" title="Device key fingerprint">{formatFingerprint(member.fingerprint)}</span>
              </li>
            ))}
          </ul>
          {model.securing.length > 0 && (
            <p className="call-security-note">
              Still getting keys: {listNames(model, model.securing)}. They can't hear the call yet.
            </p>
          )}
        </section>
      )}

      {model.newKeys.length > 0 && (
        <section className="call-security-section call-security-new-keys">
          {model.newKeys.map((key) => (
            <p key={key.userId} className="call-security-note">
              {nameOf(model, key.userId)} is on a device key you haven't seen for them before: a new device or a
              reinstall. If you didn't expect that, compare call codes.
            </p>
          ))}
          <Button size="sm" variant="secondary" onClick={onDismissNewKeys}>Got it</Button>
        </section>
      )}
    </div>
  );
}

/** Key changes drop a few frames as they go round: only a failure this long is worth a warning. */
const UNREADABLE_GRACE_MS = 4000;

/** The ids in `ids` that have stayed in it for `ms` straight. */
function useLasting(ids: string[], ms: number): string[] {
  const since = useRef(new Map<string, number>());
  const [, rerender] = useState(0);
  const key = ids.join(",");
  const now = Date.now();
  for (const id of [...since.current.keys()]) if (!ids.includes(id)) since.current.delete(id);
  for (const id of ids) if (!since.current.has(id)) since.current.set(id, now);
  useEffect(() => {
    if (!key) return;
    const timer = setTimeout(() => rerender((n) => n + 1), ms);
    return () => clearTimeout(timer);
  }, [key, ms]);
  return ids.filter((id) => now - (since.current.get(id) ?? now) >= ms);
}

/**
 * The call's encryption in the header: a lock, and on click the call code and who holds the keys.
 * In a narrow header an encrypted or securing call shows only its icon; a problem keeps its word.
 */
export function CallSecurity({ compact = false }: { compact?: boolean }) {
  const { status, selfId, participants, unreadable, newKeys, flags, dismiss, acknowledge } = useVoiceStore(useShallow((s) => ({
    status: s.e2ee,
    selfId: s.localIdentity,
    participants: s.participants,
    unreadable: s.e2eeUnreadable,
    newKeys: s.e2eeNewKeys,
    flags: s.e2eeFlags,
    dismiss: s.dismissE2EENewKeys,
    acknowledge: s.acknowledgeE2EEFlags,
  })));
  // Hidden holders are flagged by the store's tracker, latched until acknowledged; here only a
  // lasting decryption failure waits before it is shown.
  const raw = status ? callSecurityModel(status, selfId, participants, unreadable, newKeys, flags) : null;
  const unreadableNow = useLasting(raw?.unreadable ?? [], UNREADABLE_GRACE_MS);
  if (!raw) return null;
  const model = { ...raw, unreadable: unreadableNow };
  const look = lookOf(model);
  const flagged = newKeys.length > 0 && look === "encrypted";

  return (
    <Popover
      side="bottom"
      align="end"
      aria-label="Call encryption"
      trigger={
        <HeaderReadout
          className="call-security"
          data-look={look}
          data-flagged={flagged || undefined}
          aria-label={`${HEADLINE[look]}. Show call code and who can hear`}
          icon={<TriggerIcon look={look} />}
          word={TRIGGER_LABEL[look]}
          detail={HEADLINE[look]}
          compact={compact}
          alert={look === "failed" || look === "warning"}
        />
      }
    >
      <CallSecurityDetails model={model} onDismissNewKeys={dismiss} onAcknowledgeFlags={acknowledge} />
    </Popover>
  );
}
