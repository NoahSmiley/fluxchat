#!/usr/bin/env python3
"""Builds the emoji picker's sprite sheets: one image per category of the picker
(@emoji-mart/data), every emoji the picker offers drawn at 2x its 22 px cell, and the list of
which emoji sits where (src/lib/emojiSprites.ts). The picker's grid and the composer's emoji
suggestions draw from these; messages keep the SVGs in public/emoji.

The pictures are the PNGs of the same Twemoji release as public/emoji (scripts/twemoji.mjs,
package.json's "twemoji"), scaled from 72 px with Lanczos, and saved as near-lossless WebP
(cwebp -near_lossless 40: half the bytes of lossless, with edges and colours kept, where lossy
WebP blurs a flag's colour boundaries). Run it after scripts/twemoji.mjs:

    python3 -P scripts/emoji-sprites.py [--release <unpacked twemoji-x.y.z dir>]

Needs Python 3 with Pillow, and cwebp (libwebp's tools: `brew install webp`). Without --release
it downloads the release.
"""
import argparse
import io
import json
import re
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
# Each emoji is drawn GLYPH px square, inside a PITCH px cell whose clear margin keeps a scaled
# sheet from bleeding a neighbour's edge into the cell beside it. Kept in step with emojiSprites.ts.
GLYPH = 44
PITCH = 48
COLUMNS = 10
OUT_DIR = ROOT / "public" / "emoji-sprites"
MANIFEST = ROOT / "src" / "lib" / "emojiSprites.ts"


def twemoji_version():
    pin = json.loads((ROOT / "package.json").read_text())["dependencies"]["twemoji"]
    match = re.fullmatch(r"npm:@twemoji/api@(\d+\.\d+\.\d+)", pin)
    if not match:
        raise SystemExit(f"package.json's twemoji should be npm:@twemoji/api@x.y.z, not {pin}")
    return match.group(1)


def icon_of(native):
    """Twemoji's name for an emoji (src/lib/emoji.ts iconOf): its code points, without U+FE0F
    unless it has a joiner."""
    text = native if "‍" in native else native.replace("️", "")
    return "-".join(f"{ord(c):x}" for c in text)


def bundled_icons():
    source = (ROOT / "src" / "lib" / "twemojiFiles.ts").read_text()
    return set(re.search(r'TWEMOJI_FILES = "([^"]*)"', source).group(1).split())


def picker_sheets():
    """(category id, [icon, ...]) in the picker's order: each category's emoji, default skin,
    only those with a bundled image (src/components/emojiPickerData.ts standardCell)."""
    data = json.loads((ROOT / "node_modules" / "@emoji-mart" / "data" / "sets" / "15" / "native.json").read_text())
    bundled = bundled_icons()
    sheets = []
    for category in data["categories"]:
        icons = []
        for emoji_id in category["emojis"]:
            entry = data["emojis"].get(emoji_id)
            if not entry:
                continue
            icon = icon_of(entry["skins"][0]["native"])
            if icon in bundled and icon not in icons:
                icons.append(icon)
        sheets.append((category["id"], icons))
    return sheets


def release_pngs(release, work):
    if release:
        return Path(release) / "assets" / "72x72"
    version = twemoji_version()
    url = f"https://github.com/jdecked/twemoji/archive/refs/tags/v{version}.tar.gz"
    with urllib.request.urlopen(url) as response:
        data = response.read()
    prefix = f"twemoji-{version}/assets/72x72/"
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        members = [m for m in tar.getmembers() if m.name.startswith(prefix) and m.name.endswith(".png") and m.isfile()]
        for member in members:
            member.name = Path(member.name).name
            tar.extract(member, work, filter="data")
    return Path(work)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--release", help="an unpacked twemoji release, instead of downloading it")
    args = parser.parse_args()
    work = tempfile.mkdtemp(prefix="twemoji-png-")
    try:
        pngs = release_pngs(args.release, work)
        sheets = picker_sheets()
        if OUT_DIR.exists():
            shutil.rmtree(OUT_DIR)
        OUT_DIR.mkdir(parents=True)
        total = 0
        for name, icons in sheets:
            rows = -(-len(icons) // COLUMNS)
            sheet = Image.new("RGBA", (COLUMNS * PITCH, rows * PITCH), (0, 0, 0, 0))
            margin = (PITCH - GLYPH) // 2
            for i, icon in enumerate(icons):
                with Image.open(pngs / f"{icon}.png") as source:
                    glyph = source.convert("RGBA").resize((GLYPH, GLYPH), Image.Resampling.LANCZOS)
                col, row = i % COLUMNS, i // COLUMNS
                sheet.paste(glyph, (col * PITCH + margin, row * PITCH + margin))
            png = Path(work) / f"{name}.png"
            sheet.save(png)
            path = OUT_DIR / f"{name}.webp"
            subprocess.run(["cwebp", "-quiet", "-near_lossless", "40", "-z", "9", str(png), "-o", str(path)], check=True)
            total += path.stat().st_size
            print(f"{name}: {len(icons)} emoji, {sheet.width}x{sheet.height}, {path.stat().st_size / 1024:.0f} KB")
        lines = [
            "// The picker's emoji sprite sheets (public/emoji-sprites): each category's emoji in the",
            "// picker's order, by Twemoji's names. Generated by scripts/emoji-sprites.py; don't edit.",
            f"export const SPRITE_GLYPH = {GLYPH};",
            f"export const SPRITE_PITCH = {PITCH};",
            f"export const SPRITE_COLUMNS = {COLUMNS};",
            "export const EMOJI_SPRITES: Record<string, string> = {",
            *[f'  {name}: "{" ".join(icons)}",' for name, icons in sheets],
            "};",
            "",
        ]
        MANIFEST.write_text("\n".join(lines))
        print(f"{sum(len(i) for _, i in sheets)} emoji in {len(sheets)} sheets, {total / 1024:.0f} KB; {MANIFEST.relative_to(ROOT)}")
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
