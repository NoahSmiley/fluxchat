import { LinkDialog } from "./LinkDialog.js";
import { RecoveryKeyDialog } from "./RecoveryKeyDialog.js";

/** The DM key dialogs that can open from anywhere: a new recovery key, and linking a computer. */
export function DMKeysDialogs() {
  return (
    <>
      <RecoveryKeyDialog />
      <LinkDialog />
    </>
  );
}
