import { LinkDialog } from "./LinkDialog.js";
import { RecoveryKeyDialog } from "./RecoveryKeyDialog.js";
import { RestoreDialog } from "./RestoreDialog.js";

/**
 * The DM key dialogs that can open from anywhere: a new recovery key, linking a computer, and
 * putting this computer's keys back on a server that has gone behind.
 */
export function DMKeysDialogs() {
  return (
    <>
      <RecoveryKeyDialog />
      <LinkDialog />
      <RestoreDialog />
    </>
  );
}
