// Prints password vectors made by the desktop's own code (src/lib/password/derive.ts, on hash-wasm),
// for FluxKit's PasswordTests to hold the phone's Argon2id and NFKC to: passwords that NFKC changes
// (a ligature, fullwidth letters, a combining accent, compatibility numerals) and costs with more
// than one lane, all cheap enough to run on every `swift test`. Run it when derive.ts changes:
//   node ios/scripts/password-vectors.mjs > ios/FluxKit/Tests/FluxKitTests/Fixtures/password/nfkc.json
// FLUX_NODE_MODULES: the desktop's node_modules (default the repo's), for esbuild and hash-wasm.
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const nodeModules = process.env.FLUX_NODE_MODULES ?? join(repo, "node_modules");

const scratch = mkdtempSync(join(tmpdir(), "password-vectors-"));
const bundle = join(scratch, "derive.mjs");
const require = createRequire(join(nodeModules, "noop.js"));
await require("esbuild").build({
  entryPoints: [join(repo, "src/lib/password/derive.ts")],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: bundle,
  alias: { "@": join(repo, "src") },
  nodePaths: [nodeModules],
  logLevel: "warning",
});
const { argon2Master, keysFromMaster } = await import(pathToFileURL(bundle).href);
rmSync(scratch, { recursive: true });

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const cheap = { alg: "argon2id", m: 8192, t: 1, p: 1 };
const cases = [
  // NFKC: "ﬁ" is "fi", fullwidth letters are ASCII, "e" and a combining acute are "é", "Ⅻ" is "XII", "①" is "1".
  { password: "Ｃｏｒｒｅｃｔ ﬁsh café Ⅻ ①", salt: "AAECAwQFBgcICQoLDA0ODw", kdf: cheap },
  // The same password already normalized: the same keys.
  { password: "Correct fish café XII 1", salt: "AAECAwQFBgcICQoLDA0ODw", kdf: cheap },
  // Lanes: computed one after another on the phone, which must give what hash-wasm gives.
  { password: "correct horse battery staple", salt: "_-7dzLuqmYh3ZlVEMyIRAA", kdf: { alg: "argon2id", m: 8192, t: 2, p: 2 } },
  { password: "correct horse battery staple", salt: "_-7dzLuqmYh3ZlVEMyIRAA", kdf: { alg: "argon2id", m: 8192, t: 1, p: 4 } },
];

const vectors = [];
for (const c of cases) {
  const master = await argon2Master(c.password, new Uint8Array(Buffer.from(c.salt, "base64url")), c.kdf);
  const keys = await keysFromMaster(master);
  vectors.push({
    ...c,
    normalized: c.password.normalize("NFKC"),
    master: b64url(master),
    fluxKey: keys.authKey,
    unlockKey: b64url(keys.unlockKey),
  });
}
const hashWasm = require("hash-wasm/package.json").version;
const note = `Made by ios/scripts/password-vectors.mjs: src/lib/password/derive.ts (hash-wasm ${hashWasm}) run in Node.`;
console.log(JSON.stringify({ note, vectors }, null, 2));
