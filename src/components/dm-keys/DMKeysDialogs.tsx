import { KeyChangeDialog } from "./KeyChangeDialog.js";
import { ResetPasswordDialog } from "./PasswordDialogs.js";
import { RestoreDialog } from "./RestoreDialog.js";

/**
 * The DM key dialogs that can open from anywhere: the new password after it changed elsewhere,
 * removing a computer or starting over, and putting this computer's keys back on a server that
 * has gone behind.
 */
export function DMKeysDialogs() {
  return (
    <>
      <ResetPasswordDialog />
      <KeyChangeDialog />
      <RestoreDialog />
    </>
  );
}
