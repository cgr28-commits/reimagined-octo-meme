#!/usr/bin/env python3
"""
Blend the three airport pictures into one: Belfast International, Dublin Airport Terminal 2, Belfast City
(owner, 29 Dec 2026: Belfast City Airport "to the right beside Dublin airport").

Run: python3 scripts/create-three-airports-hero.py && node scripts/optimize-three-airports-hero.mjs
Needs: pip install opencv-python-headless numpy

Reads  public/images/hero/d3-concept-{belfast-international,dublin-airport,belfast-city}.jpg (1600 x 900 each)
Writes public/images/hero/desktop-three-airports-dusk.jpg (1920 x 1080, the same shape as the two-airport picture)

Meant for a framed picture with nothing over it. Behind today's desktop quote card, Belfast City is mostly covered.
"""
from pathlib import Path

import cv2
import numpy as np

HERO = Path(__file__).resolve().parent.parent / "public/images/hero"
W, H = 1920, 1080
NAVY = np.float32([56, 28, 7])  # brand navy #071C38, in BGR

# Where each picture lands on the canvas: scale, x, y
INTERNATIONAL = (0.95, -583, -55)
DUBLIN = (0.66, 110, 195)
CITY = (0.62, 955, 140)
SUNSET = (1.35, -240, -311)  # the sky and road to the right, from the Belfast International picture
DUSK = (1.0, -327, 220)  # the sky to the left, from the Dublin picture

# Building outlines, in each picture's own pixels
INTERNATIONAL_EDGE = [
    (0, 448), (642, 118), (700, 163), (800, 247), (900, 330), (1000, 400), (1100, 462), (1165, 500),
    (1172, 640), (1270, 655), (1270, 900), (0, 900),
]
DUBLIN_EDGE = [
    (560, 524), (580, 503), (600, 484), (620, 466), (640, 449), (660, 434), (680, 419), (700, 406), (720, 394),
    (740, 382), (760, 371), (780, 358), (800, 346), (820, 333), (826, 320), (836, 303), (848, 296), (862, 296),
    (870, 299), (882, 299), (901, 274), (922, 262), (942, 249), (960, 240), (980, 229), (1000, 223), (1050, 215),
    (1100, 221), (1150, 238), (1200, 262), (1300, 315), (1400, 368), (1500, 422), (1600, 476), (1600, 846),
    (1400, 823), (1200, 801), (1000, 779), (900, 772), (700, 760), (560, 748),
]
CITY_EDGE = [
    (0, 184), (20, 174), (50, 169), (80, 168), (452, 168), (470, 163), (500, 160), (530, 161), (545, 168),
    (1440, 169), (1475, 173), (1500, 183), (1518, 200), (1526, 225), (1537, 349), (1600, 349), (1600, 900), (0, 900),
]

X = np.arange(W, dtype=np.float32)[None, :]
Y = np.arange(H, dtype=np.float32)[:, None]


def smooth(t):
    t = np.clip(t, 0, 1)
    return t * t * (3 - 2 * t)


def matrix(place):
    k, x, y = place
    return np.float32([[k, 0, x], [0, k, y]])


def lay(img, place):
    flags = cv2.INTER_AREA if place[0] < 1 else cv2.INTER_CUBIC
    return cv2.warpAffine(img, matrix(place), (W, H), flags=flags, borderMode=cv2.BORDER_REFLECT_101).astype(np.float32)


def cut_out(edge, place):
    m = np.zeros((900, 1600), np.uint8)
    cv2.fillPoly(m, [np.int32(edge)], 255)
    m = cv2.erode(m, np.ones((3, 3), np.uint8), borderValue=255)
    m = cv2.warpAffine(m, matrix(place), (W, H), flags=cv2.INTER_AREA).astype(np.float32) / 255
    return cv2.GaussianBlur(m, (0, 0), 0.7)


def mix(under, over, alpha):
    alpha = alpha[..., None]
    return under * (1 - alpha) + over * alpha


def place_building(canvas, img, place, alpha, shadow):
    if shadow:
        s = cv2.GaussianBlur(alpha, (0, 0), 14) * shadow
        canvas = canvas * (1 - (s * (1 - alpha))[..., None])
    return mix(canvas, lay(img, place), alpha)


def tidy_dublin(img):
    """Paint out a taxi, two distant cars and a wall sign, as in the two-airport picture."""
    m = np.zeros(img.shape[:2], np.uint8)
    for a, b in [((700, 742), (885, 862)), ((462, 748), (528, 775)), ((968, 692), (996, 720))]:
        cv2.rectangle(m, a, b, 255, -1)
    return cv2.inpaint(img, m, 7, cv2.INPAINT_TELEA)


def lift_city_sign(img):
    """Lighten the wall behind the navy Belfast City letters so the sign can be read at phone size."""
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV).astype(np.float32)
    w = np.zeros(img.shape[:2], np.float32)
    w[165:350, :] = 1
    w = cv2.GaussianBlur(w, (0, 0), 3)
    w *= np.clip((hsv[..., 2] - 105) / 60, 0, 1) * np.clip((95 - hsv[..., 1]) / 40, 0, 1)
    w[:166] = 0
    hsv[..., 2] = np.clip(hsv[..., 2] * (1 + 0.42 * w), 0, 250)
    hsv[..., 1] *= 1 - 0.35 * w
    return cv2.cvtColor(hsv.astype(np.uint8), cv2.COLOR_HSV2BGR)


def main():
    international, dublin, city = [
        cv2.imread(str(HERO / f"d3-concept-{n}.jpg")) for n in ("belfast-international", "dublin-airport", "belfast-city")
    ]
    dublin, city = tidy_dublin(dublin), lift_city_sign(city)

    # Sky and ground. The sunset picture's own building is covered with sky and road from further along it.
    canvas = lay(international, SUNSET)
    shifted = canvas.copy()
    shifted[:, 1100:1460] = canvas[:, 1430:1790]
    width = np.where(Y < 500, 55 + 60 * smooth((500 - Y) / 120), 45)
    canvas = mix(canvas, shifted, (1 - smooth((X - 1345) / width)) * (X >= 1100))
    left = mix(lay(dublin, DUSK), lay(international, INTERNATIONAL), smooth((Y - 560) / 60) * np.ones((1, W), np.float32))
    # above the Dublin sky's own top edge the reflection would show a roof: mirror the rows just below it instead
    left[:14] = left[14:28][::-1]
    canvas = mix(canvas, left, (1 - smooth((X - 1150) / 115)) * np.ones((H, 1), np.float32))

    # Buildings, back to front
    k, _, y = CITY
    canvas = place_building(canvas, city, CITY, cut_out(CITY_EDGE, CITY) * (1 - smooth((Y - (k * 872 + y)) / (k * 26))), 0)
    canvas = place_building(canvas, international, INTERNATIONAL, cut_out(INTERNATIONAL_EDGE, INTERNATIONAL), 0.45)
    k, x, _ = DUBLIN
    canvas = place_building(canvas, dublin, DUBLIN, cut_out(DUBLIN_EDGE, DUBLIN) * (1 - smooth((X - (k * 1540 + x)) / (k * 58))), 0.45)

    # Tone down to match the two-airport picture, then fade the foot into the brand navy
    lab = cv2.cvtColor(np.clip(canvas, 0, 255).astype(np.uint8), cv2.COLOR_BGR2LAB).astype(np.float32)
    lab[..., 0] = np.clip(128 + (lab[..., 0] - 128) * 0.84 - 3, 0, 255)
    lab[..., 1:] = 128 + (lab[..., 1:] - 128) * 0.68
    canvas = cv2.cvtColor(np.clip(lab, 0, 255).astype(np.uint8), cv2.COLOR_LAB2BGR).astype(np.float32)
    canvas = mix(canvas, np.broadcast_to(NAVY, canvas.shape), smooth((Y - 700) / 105) * np.ones((1, W), np.float32))

    out = HERO / "desktop-three-airports-dusk.jpg"
    cv2.imwrite(str(out), np.clip(canvas, 0, 255).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 92])
    print(f"Wrote {out.relative_to(HERO.parent.parent.parent)}")


if __name__ == "__main__":
    main()
