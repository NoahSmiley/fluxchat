// The protocol core (crates/flux-e2ee) as WASM, built by scripts/build-e2ee-wasm.sh into
// ./pkg. In the app, Vite serves pkg/flux_e2ee_bg.wasm as an asset and init() fetches it.
// Tests instantiate it from the file with initSync() first, after which this is a no-op.
import init from "./pkg/flux_e2ee.js";

let loading: Promise<void> | null = null;

/** Loads the WASM once; every use of ./pkg waits on this. */
export function loadE2ee(): Promise<void> {
  loading ??= init().then(
    () => undefined,
    (err: unknown) => {
      loading = null;
      throw err;
    },
  );
  return loading;
}
