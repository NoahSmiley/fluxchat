import { useCallback, useEffect, useState } from "react";
import type { AccountCode } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { dbg } from "@/lib/debug.js";
import { Button } from "@/components/ui/index.js";
import { AccountCodeDialog, type AccountCodeTarget } from "@/components/modals/AccountCodeDialog.js";
import { SettingsError, SettingsRow, SettingsSection } from "./SettingsSection.js";

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "long" });

const isOpen = (code: AccountCode) => !code.usedAt && new Date(code.expiresAt).getTime() > Date.now();

function codeLabel(code: AccountCode): string {
  if (code.kind === "reset") return `Password code for ${code.username ?? "someone who left"}`;
  return code.note ? `Invite for ${code.note}` : "Invite";
}

function codeState(code: AccountCode): string {
  const made = code.createdBy ? `Made by ${code.createdBy}` : "Made on the server";
  if (code.usedAt) return `${made}. ${code.usedBy ? `Used by ${code.usedBy}` : "Used"} on ${day(code.usedAt)}.`;
  return isOpen(code) ? `${made}. Works until ${day(code.expiresAt)}.` : `${made}. Expired on ${day(code.expiresAt)}.`;
}

/**
 * For admins: making an invite, and the codes made lately (invites and password codes), whose
 * digits only making one shows. An unused one can be cancelled. `version` changes when a code may
 * have been made or used elsewhere on the page.
 */
export function InvitesSection({ serverId, version }: { serverId: string; version: number }) {
  const [codes, setCodes] = useState<AccountCode[]>([]);
  const [error, setError] = useState("");
  const [making, setMaking] = useState<AccountCodeTarget | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setCodes(await api.listAccountCodes(serverId));
    } catch (err) {
      dbg("chat", "Loading the codes failed", err);
      setError("Couldn't load the codes.");
    }
  }, [serverId]);
  useEffect(() => void load(), [load, version]);

  async function cancel(code: AccountCode) {
    setCancelling(code.id);
    setError("");
    try {
      await api.cancelAccountCode(serverId, code.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't cancel it");
    }
    await load();
    setCancelling(null);
  }

  return (
    <SettingsSection label="Invites">
      <SettingsRow label="Invite someone" description="Flux has no open sign-up: each person needs a code an admin made for them.">
        <Button onClick={() => setMaking({ kind: "invite", serverId })}>Create invite</Button>
      </SettingsRow>
      {codes.map((code) => (
        <SettingsRow key={code.id} label={codeLabel(code)} description={codeState(code)}>
          {isOpen(code) && code.mayCancel && <Button size="sm" variant="ghost" onClick={() => cancel(code)} loading={cancelling === code.id}>Cancel code</Button>}
        </SettingsRow>
      ))}
      {error && <SettingsError>{error}</SettingsError>}
      <AccountCodeDialog target={making} onClose={() => setMaking(null)} onMade={load} />
    </SettingsSection>
  );
}
