import { useState } from "react";
import { ShieldCheck } from "lucide-react";
import type { DMChannel } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { Tooltip } from "@/components/ui/index.js";
import { SafetyCodeDialog } from "./SafetyCodeDialog.js";
import "./dm-keys.css";

/**
 * "Verify" in a conversation's header, as the call header's encryption button: the safety code,
 * at any time. Shown when this computer has the account's key to work it out from (not while it
 * is locked, nor against a server from before key backups, where keys change with every install).
 */
export function DMVerify({ dm }: { dm: DMChannel | undefined }) {
  const available = useCryptoStore((s) => s.mode === "ready" || s.mode === "unset");
  const changed = useCryptoStore((s) => (dm ? !!s.notices[dm.otherUser.id] : false));
  const selfId = useAuthStore((s) => s.user?.id);
  const [open, setOpen] = useState(false);
  // Notes to yourself have nobody to compare a code with.
  if (!dm || !available || dm.otherUser.id === selfId) return null;
  const name = dm.otherUser.username;
  return (
    <>
      <Tooltip content={`Compare a code with ${name}`} side="bottom">
        <button type="button" className="call-security" aria-label={`Verify encryption with ${name}`} onClick={() => setOpen(true)}>
          <ShieldCheck className="call-security-icon" aria-hidden="true" />
          <span>Verify</span>
        </button>
      </Tooltip>
      <SafetyCodeDialog open={open} afterChange={changed} onClose={() => setOpen(false)} dmChannelId={dm.id} other={dm.otherUser} />
    </>
  );
}
