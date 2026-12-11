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
  "arrow-down", "arrow-left", "at-sign", "audio-lines", "bell", "bell-off", "calendar-days", "camera", "chart-bar-big", "check",
  "chevron-down", "chevron-right", "circle-alert", "corner-down-right", "download", "ellipsis", "external-link", "forward",
  "copy", "file", "file-archive", "file-audio", "file-code", "file-text", "file-video", "folder", "hash", "house", "image", "link",
  "lock", "log-out", "menu", "message-square-text", "messages-square", "paperclip", "pencil", "pin", "pin-off", "play", "plus",
  "reply", "search", "send-horizontal", "settings", "share", "smile", "smile-plus", "star", "sticker", "trash-2", "user",
  "users", "video", "volume-2",
  "workflow", "x",
  // The call bar (Call/CallBar.swift), as the desktop's voice controls.
  "mic", "mic-off", "headphones", "headphone-off", "phone-off",
  // The call's stage (Screens/Room/Stage.swift): a sharer's mark, as the desktop's StageFace.tsx.
  "screen-share",
  // Streams, the room's music and the soundboard (Screens/Room), as the desktop's call tabs.
  "monitor", "music", "pause", "skip-forward", "volume-1", "volume-x", "maximize-2", "minimize-2",
  "picture-in-picture-2", "star", "activity",
  // Direct messages and their keys (Screens/DMs), as the desktop's.
  "key-round", "shield-alert", "shield-check", "square-pen", "triangle-alert",
  // The message menu's Save image, and the emoji picker's jump bar (Recently used, Favorites'
  // remove, the categories), as the desktop's (messageActions.tsx, emojiPickerData.ts).
  "image-down", "clock", "star-off", "leaf", "apple", "volleyball", "car", "lightbulb", "heart", "flag",
  // The desktop's marks for a message and editing your profile (ProfileCard.tsx).
  "message-square", "user-pen",
];

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "Contents.json"), JSON.stringify({ info: { author: "xcode", version: 1 } }, null, 2) + "\n");

// The desktop's own marks, drawn on lucide's grid beside them: "GIF" in a rounded frame
// (src/components/chat/gifs/GifIcon.tsx).
const own = {
  gif: '<rect x="2" y="5" width="20" height="14" rx="2.5"/><path d="M9.5 9.5H7.5a2.5 2.5 0 0 0 0 5H9.5V12H8"/>' +
    '<path d="M12.5 9.5v5"/><path d="M18.5 9.5H15.5v5M15.5 12h2.25"/>',
  // A favourite's star, lucide's star filled (GifTab.tsx draws it with fill="currentColor").
  "star-filled": '<path fill="#000" d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/>',
};

for (const name of [...names, ...Object.keys(own)]) {
  let children = own[name];
  if (!children) {
    const js = readFileSync(join(source, `${name}.js`), "utf8");
    // createLucideIcon("Name", [[tag, attrs], ...]): the array is plain data.
    const literal = js.slice(js.indexOf("[", js.indexOf("createLucideIcon(")), js.lastIndexOf("]") + 1);
    const nodes = Function(`"use strict"; return (${literal});`)();
    children = nodes
      .map(([tag, attrs]) => {
        const list = Object.entries(attrs).filter(([key]) => key !== "key").map(([key, value]) => `${key}="${value}"`);
        return `<${tag} ${list.join(" ")}/>`;
      })
      .join("");
  }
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
console.log(`wrote ${names.length + Object.keys(own).length} icons into ${out}`);
