// What the desktop shell (Tauri) answers the DM code, for a desktop peer in Node (peer.ts): only
// `device_name` (src/lib/dm-keys/device.ts), the computer's network name, here the peer's.
export async function invoke<T>(command: string): Promise<T> {
  if (command === "device_name") return (process.env.PEER_DEVICE_NAME ?? null) as T;
  throw new Error(`the harness's desktop shell has no command ${command}`);
}
