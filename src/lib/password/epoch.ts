// The vault epoch this computer last had the password entered at (docs/E2EE.md, "A password
// changed or reset"). The server moves the epoch on when a password changed or reset drops the vault,
// so a computer that holds the account's keys and is behind asks for the new password, which moves
// the keys to a new vault. It is kept with the computer's other data: a reinstall forgets it with
// the keys.

const key = (userId: string) => `flux-vault-epoch:${userId}`;

/** The epoch the password was last entered at here; 0 when it never was. */
export function vaultEpochSeen(userId: string): number {
  try {
    const seen = Number(localStorage.getItem(key(userId)));
    return Number.isSafeInteger(seen) && seen > 0 ? seen : 0;
  } catch {
    return 0;
  }
}

/** The password was entered here at `epoch`. Never goes back: a stale answer can't hide a reset. */
export function sawVaultEpoch(userId: string, epoch: number): void {
  if (!Number.isSafeInteger(epoch) || epoch <= vaultEpochSeen(userId)) return;
  try {
    localStorage.setItem(key(userId), String(epoch));
  } catch {
    // Not kept: the next check asks again, which is harmless.
  }
}
