// Cuts the desktop picker's emoji data (@emoji-mart/data, set 15) down to what the iPhone app
// needs: each emoji's id, name, character (default skin) and keywords in the data's own order,
// and the categories with the desktop's names. Run it when the package is updated:
//   node ios/scripts/emoji-data.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "../../node_modules/@emoji-mart/data/sets/15/native.json");
const out = join(here, "../Flux/Resources/emoji.json");
const data = JSON.parse(readFileSync(source, "utf8"));

// src/components/emojiPickerData.ts
const names = {
  people: "Smileys and people",
  nature: "Animals and nature",
  foods: "Food and drink",
  activity: "Activities",
  places: "Travel and places",
  objects: "Objects",
  symbols: "Symbols",
  flags: "Flags",
};

const catalog = {
  categories: data.categories.map((c) => ({ id: c.id, name: names[c.id] ?? c.id, emojis: c.emojis })),
  emojis: Object.values(data.emojis).map((e) => [e.id, e.name, e.skins[0].native, e.keywords]),
};
writeFileSync(out, JSON.stringify(catalog) + "\n");
console.log(`wrote ${catalog.emojis.length} emoji in ${catalog.categories.length} categories to ${out}`);
