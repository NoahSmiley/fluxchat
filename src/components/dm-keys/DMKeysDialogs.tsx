import { KeyChangeDialog } from "./KeyChangeDialog.js";
import { ChoosePasswordDialog } from "./PasswordDialogs.js";
import { RestoreDialog } from "./RestoreDialog.js";

/**
 * The DM key dialogs that can open from anywhere: choosing a first password (joined with a code),
 * removing a computer or starting over, and putting this computer's keys back on a server that has
 * gone behind.
 */
export function DMKeysDialogs() {
  return (
    <>
      <ChoosePasswordDialog />
      <KeyChangeDialog />
      <RestoreDialog />
    </>
  );
}
