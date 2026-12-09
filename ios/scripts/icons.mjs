// Writes the lucide icons the app uses into its asset catalog as template SVGs, drawn the way the
// desktop draws them (stroke 1.75, DESIGN.md), from the lucide-react the desktop ships.
//
//   node ios/scripts/icons.mjs [path to lucide-react/dist/esm/icons]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = process.argv[2] ?? join(here, "../../node_modules/lucide-react/dist/esm/icons");
const out = join(here, "../Flux/Resources/Assets.xcassets/Icons");

// Each one is used somewhere in the app (Design/Icon.swift lists them).
const names = [
  "arrow-left", "at-sign", "audio-lines", "bell", "bell-off", "camera", "check", "chevron-down", "chevron-right", "circle-alert",
  "copy", "file", "file-archive", "file-audio", "file-code", "file-text", "file-video", "folder", "house", "image",
  "lock", "log-out", "menu", "message-square-text", "messages-square", "paperclip", "pencil", "pin", "play", "plus",
  "reply", "search", "send-horizontal", "settings", "share", "smile", "smile-plus", "trash-2", "users", "volume-2",
  "workflow", "x",
  // The call bar (Call/CallBar.swift), as the desktop's voice controls.
  "mic", "mic-off", "headphones", "headphone-off", "phone-off",
  // Streams, the room's music and the soundboard (Screens/Room), as the desktop's call tabs.
  "monitor", "music", "pause", "skip-forward", "volume-1", "volume-x", "maximize-2", "minimize-2",
  "picture-in-picture-2", "star", "activity",
  // Direct messages and their keys (Screens/DMs), as the desktop's.
  "key-round", "shield-alert", "shield-check", "square-pen", "triangle-alert",
];

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "Contents.json"), JSON.stringify({ info: { author: "xcode", version: 1 } }, null, 2) + "\n");

for (const name of names) {
  const js = readFileSync(join(source, `${name}.js`), "utf8");
  // createLucideIcon("Name", [[tag, attrs], ...]): the array is plain data.
  const literal = js.slice(js.indexOf("[", js.indexOf("createLucideIcon(")), js.lastIndexOf("]") + 1);
  const nodes = Function(`"use strict"; return (${literal});`)();
  const children = nodes
    .map(([tag, attrs]) => {
      const list = Object.entries(attrs).filter(([key]) => key !== "key").map(([key, value]) => `${key}="${value}"`);
      return `<${tag} ${list.join(" ")}/>`;
    })
    .join("");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#000" ` +
    `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${children}</svg>\n`;
  const set = join(out, `${name}.imageset`);
  mkdirSync(set, { recursive: true });
  writeFileSync(join(set, `${name}.svg`), svg);
  writeFileSync(
    join(set, "Contents.json"),
    JSON.stringify(
      {
        images: [{ filename: `${name}.svg`, idiom: "universal" }],
        info: { author: "xcode", version: 1 },
        properties: { "preserves-vector-representation": true, "template-rendering-intent": "template" },
      },
      null,
      2,
    ) + "\n",
  );
}
console.log(`wrote ${names.length} icons into ${out}`);
