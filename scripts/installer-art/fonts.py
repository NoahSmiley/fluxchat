# Makes the two static Inter fonts the Windows installer draws its words with, from the variable
# Inter the app already bundles (@fontsource-variable/inter, Latin, weight and optical-size axes):
#
#   src-tauri/windows/fonts/Inter-Regular.ttf    family "Inter", 400, text optical size (14)
#   src-tauri/windows/fonts/Inter-SemiBold.ttf   family "Inter SemiBold", 600, optical size 24
#
# Windows' GDI picks a face by its legacy family name, so each gets its own. Inter is under the SIL
# Open Font License 1.1 (src-tauri/windows/fonts/OFL.txt); the fonts keep its notice in their names.
#
#   python3 scripts/installer-art/fonts.py     (needs fontTools and brotli: pip install fonttools brotli)
import os
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
SRC = os.path.join(ROOT, "node_modules/@fontsource-variable/inter/files/inter-latin-opsz-normal.woff2")
OUT = os.path.join(ROOT, "src-tauri/windows/fonts")

for file, family, weight, opsz in (("Inter-Regular.ttf", "Inter", 400, 14), ("Inter-SemiBold.ttf", "Inter SemiBold", 600, 24)):
    font = TTFont(SRC)
    font.flavor = None
    font = instantiateVariableFont(font, {"wght": weight, "opsz": opsz})
    names = font["name"]
    for rec in list(names.names):
        if rec.nameID in (1, 2, 3, 4, 6, 13, 14, 16, 17, 21, 22, 25):
            names.removeNames(nameID=rec.nameID)
    ps = family.replace(" ", "") + "-Regular"
    license = "This Font Software is licensed under the SIL Open Font License, Version 1.1."
    for nid, value in ((1, family), (2, "Regular"), (3, f"{ps};flux-installer"), (4, family), (6, ps),
                       (13, license), (14, "https://openfontlicense.org")):
        names.setName(value, nid, 3, 1, 0x409)
        names.setName(value, nid, 1, 0, 0)
    font["OS/2"].usWeightClass = weight
    font["OS/2"].fsSelection = (font["OS/2"].fsSelection & ~0b1100001) | 0b1000000  # REGULAR only
    font["head"].macStyle = 0
    font.save(os.path.join(OUT, file))
    print("wrote", file, os.path.getsize(os.path.join(OUT, file)), "bytes")
