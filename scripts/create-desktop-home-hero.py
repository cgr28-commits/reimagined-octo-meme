#!/usr/bin/env python3
"""Make the desktop home page photograph: Belfast International (left) with Dublin Airport Terminal 2 (centre).

Owner request, 25 Dec 2026 ("It should be desktop also"). The phone and tablet picture of the same two airports is
mobile-belfast-dublin-airports-dusk.*; this is its desktop counterpart and does not touch that file.

Run from the repository root (needs python3 with opencv-python and numpy; it is not part of the build or of CI):

    python3 scripts/create-desktop-home-hero.py

It reads the two airport pictures already on the site and writes the 1920 x 1080 master:

    public/images/hero/d3-concept-belfast-international.jpg   (1600 x 900)
    public/images/hero/d3-concept-dublin-airport.jpg          (1600 x 900)
 -> public/images/hero/desktop-belfast-dublin-airports-dusk.jpg

Then make the copies the page asks for (src/lib/homepage-desktop-hero.ts) with
scripts/optimize-homepage-desktop-hero.mjs.

How the picture is laid out, and why (measured on the desktop home page, 1280 to 2560 pixels wide):
- The heading and text sit over the left half under a dark tint, and the quote card covers roughly the right 40%.
  What stays clear is the band under the header, the gap between the heading and the quote card, and the far right.
- Belfast International is on the left with both of its signs in the band under the header.
- Dublin Airport Terminal 2 stands in front of Belfast's far wing, with its sign in the gap beside the heading.
- Belfast International's own sunset sky and forecourt fill the right-hand side.
- Both buildings are drawn at or below their own resolution (0.95 and 0.86), so neither is enlarged. Only the
  right-hand sky and horizon are enlarged (1.35).
- The colours are toned down to match the phone picture, and the ground fades into the site's navy, where the page
  itself fades to navy.
- Painted out: the taxi and two distant cars on the Dublin road (that road is not used), a small red wall sign on
  the terminal, and a litter bin on the Belfast forecourt that would stand half-hidden at the terminal's foot.

Any value below can be overridden on the command line as key=value, for example k2=0.9.
"""
import os
import sys

import cv2
import numpy as np

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
HERO = os.path.join(ROOT, "public", "images", "hero")
OUT = os.path.join(HERO, "desktop-belfast-dublin-airports-dusk.jpg")
W, H = 1920, 1080

P = dict(
    k1=0.95, ox1=-203.0, oy1=-55.0,       # Belfast International: scale and offset on the canvas
    k2=0.86, ox2=-30.7, oy2=56.6,         # Dublin Airport Terminal 2
    kp=1.35, oxp=-240.0, oyp=-311.0,      # right-hand plate: Belfast International's sunset sky and horizon
    fade0=675.0, fade1=808.0,             # the ground fades into navy between these canvas rows
    chroma=0.66, contrast=0.82, lift=-3.0,  # toned down to the phone picture
    t2_left0=556.0, t2_left1=566.0,       # the terminal's left edge (source x): a clean edge, not a fade
    t2_right0=1280.0, t2_right1=1343.0,   # the terminal's own right-hand edge dissolves into the plate here
    bia_sky0=640.0, bia_sky1=800.0,       # Belfast sky hands over to Dublin sky between these canvas x
    plate0=1250.0, plate1=1375.0,         # Dublin sky hands over to the plate between these canvas x
)
for arg in sys.argv[1:]:
    key, value = arg.split("=")
    P[key] = float(value)

bia = cv2.imread(os.path.join(HERO, "d3-concept-belfast-international.jpg"))
dub = cv2.imread(os.path.join(HERO, "d3-concept-dublin-airport.jpg"))
if bia is None or dub is None:
    sys.exit("The two source pictures were not found under public/images/hero/")
if bia.shape[:2] != (900, 1600) or dub.shape[:2] != (900, 1600):
    sys.exit("The source pictures are no longer 1600 x 900: the outlines below would not fit them")

# Dublin picture: the taxi, two distant cars and the small red wall sign are painted out.
m = np.zeros(dub.shape[:2], np.uint8)
cv2.rectangle(m, (700, 742), (885, 862), 255, -1)
cv2.rectangle(m, (462, 748), (528, 775), 255, -1)
cv2.rectangle(m, (968, 692), (996, 720), 255, -1)
dub = cv2.inpaint(dub, m, 7, cv2.INPAINT_TELEA)
# Belfast forecourt: the litter bin that would stand half-hidden at the foot of the Dublin terminal.
mb = np.zeros(bia.shape[:2], np.uint8)
cv2.rectangle(mb, (790, 722), (852, 808), 255, -1)
bia = cv2.inpaint(bia, mb, 5, cv2.INPAINT_TELEA)


def warp(img, k, ox, oy, border=cv2.BORDER_REFLECT_101, interp=None):
    matrix = np.float32([[k, 0, ox], [0, k, oy]])
    flags = interp or (cv2.INTER_AREA if k < 1 else cv2.INTER_LANCZOS4)
    return cv2.warpAffine(img, matrix, (W, H), flags=flags, borderMode=border)


def warp_mask(mask, k, ox, oy):
    matrix = np.float32([[k, 0, ox], [0, k, oy]])
    return cv2.warpAffine(mask, matrix, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)


def poly(shape, pts):
    mask = np.zeros(shape[:2], np.uint8)
    cv2.fillPoly(mask, [np.int32(pts)], 255)
    return mask


def ramp_x(x0, x1):
    """0 at x0 rising smoothly to 1 at x1, across the canvas columns."""
    x = np.arange(W, dtype=np.float32)
    r = np.clip((x - x0) / max(1e-6, (x1 - x0)), 0, 1)
    r = r * r * (3 - 2 * r)
    return np.tile(r, (H, 1))


def blur(mask, sigma):
    return cv2.GaussianBlur(mask, (0, 0), sigma)


# Belfast International: the building (a rough outline is enough: it keeps its own sky around it).
bia_building = poly(bia.shape, [(0, 448), (642, 118), (700, 163), (800, 247), (900, 330), (1000, 400), (1100, 462),
                                (1165, 500), (1172, 640), (1270, 655), (1270, 900), (0, 900)])
# Dublin Airport Terminal 2: its outline against the sky (flank top edge, portal arch, roof)...
t2_outline = [(560, 524), (580, 503), (600, 484), (620, 466), (640, 449), (660, 434), (680, 419), (700, 406),
              (720, 394), (740, 382), (760, 371), (780, 358), (800, 346), (820, 333), (826, 320), (836, 303),
              (848, 296), (862, 296), (870, 299), (882, 299), (901, 274), (922, 262), (942, 249), (960, 240),
              (980, 229), (1000, 223), (1050, 215), (1100, 221), (1150, 238), (1200, 262), (1300, 315),
              (1400, 368), (1500, 422), (1598, 476), (1600, 480)]
# ...and its foot: the bottom of the building and of the grass bank. The Dublin road below is left out, so the
# Belfast forecourt runs in front of the terminal.
t2_foot = [(1600, 846), (1400, 823), (1200, 801), (1000, 779), (900, 772), (700, 760), (560, 748)]
t2_solid = poly(dub.shape, t2_outline + t2_foot)
t2_solid = cv2.erode(t2_solid, np.ones((3, 3), np.uint8), iterations=1)   # a little tight: no fringe of Dublin sky

L1 = warp(bia, P["k1"], P["ox1"], P["oy1"]).astype(np.float32)
L2 = warp(dub, P["k2"], P["ox2"], P["oy2"]).astype(np.float32)
plate = warp(bia, P["kp"], P["oxp"], P["oyp"], interp=cv2.INTER_CUBIC).astype(np.float32)

bia_b = warp_mask(bia_building, P["k1"], P["ox1"], P["oy1"]).astype(np.float32) / 255
bia_cover = warp_mask(np.full(bia.shape[:2], 255, np.uint8), P["k1"], P["ox1"], P["oy1"]).astype(np.float32) / 255
t2_s = warp_mask(t2_solid, P["k2"], P["ox2"], P["oy2"]).astype(np.float32) / 255
t2_cover = warp_mask(np.full(dub.shape[:2], 255, np.uint8), P["k2"], P["ox2"], P["oy2"]).astype(np.float32) / 255

# The terminal itself: a clean left edge, and its right-hand end dissolving into the plate.
t2_in = ramp_x(P["k2"] * P["t2_left0"] + P["ox2"], P["k2"] * P["t2_left1"] + P["ox2"])
t2_out = 1 - ramp_x(P["t2_right0"], P["t2_right1"])
a_t2_solid = blur(t2_s, 1.2) * t2_in * t2_out
# The terminal's own sky: above its outline, only where the Belfast building is not behind it, taking over from
# Belfast's sky on its left and handing over to the plate on its right.
not_bia = 1 - np.clip(blur(cv2.dilate(bia_b, np.ones((25, 25), np.uint8)), 14), 0, 1)
a_t2_sky = ((1 - t2_s) * blur(t2_cover, 8) * ramp_x(P["bia_sky0"], P["bia_sky1"]) * not_bia
            * (1 - ramp_x(P["plate0"], P["plate1"])))
a_t2 = np.clip(np.maximum(a_t2_solid, a_t2_sky), 0, 1)

canvas = plate.copy()
bia_right = P["k1"] * 1600 + P["ox1"]   # the Belfast layer fades out before its own right-hand edge
a1 = (np.clip(blur(bia_cover, 6), 0, 1) * (1 - ramp_x(bia_right - 260, bia_right - 20)))[..., None]
canvas = canvas * (1 - a1) + L1 * a1
canvas = canvas * (1 - a_t2[..., None]) + L2 * a_t2[..., None]

# Toned down to the look of the phone picture: less colour, softer contrast.
lab = cv2.cvtColor(np.clip(canvas, 0, 255).astype(np.uint8), cv2.COLOR_BGR2LAB).astype(np.float32)
lab[..., 0] = np.clip(128 + (lab[..., 0] - 128) * P["contrast"] + P["lift"], 0, 255)
lab[..., 1:] = 128 + (lab[..., 1:] - 128) * P["chroma"]
canvas = cv2.cvtColor(np.clip(lab, 0, 255).astype(np.uint8), cv2.COLOR_LAB2BGR).astype(np.float32)

# The ground fades into the site's navy (rgb 7, 28, 56), where the page itself fades to navy.
y = np.arange(H, dtype=np.float32)
f = np.clip((y - P["fade0"]) / (P["fade1"] - P["fade0"]), 0, 1)
f = f * f * (3 - 2 * f)
navy = np.float32([56, 28, 7])
canvas = canvas * (1 - f[:, None, None]) + navy * f[:, None, None]

cv2.imwrite(OUT, np.clip(canvas, 0, 255).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 92])
print("wrote", os.path.relpath(OUT, ROOT))
