"""The white-page split's solid blocks (scripts/scan-train/docfind.py solid_blocks; the phone's copy is
src/scan/engine/pictures.ts solidBlocks, checked by tests/scan/engine.test.mjs): two sides of an ID card scanned
at their real size on an A4 page (41 % of its width, under the bands' 45 %) are two photos; side by side, two; a
form's framed tables (white inside) and a card as pale as the paper are none (owner, 2026-11-02)."""
import importlib.util
import pathlib
import sys

import cv2
import numpy as np

HERE = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "scan-train"
sys.path.insert(0, str(HERE))
_spec = importlib.util.spec_from_file_location("docfind", HERE / "docfind.py")
docfind = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(docfind)

W, H = 2480, 3508   # A4 at 300 dpi
CW, CH = round(85.6 / 210 * W), round(54 / 297 * H)


def page(boxes, frames=()):
    rng = np.random.default_rng(5)
    img = np.full((H, W, 3), 250, np.int16) + rng.integers(-6, 7, (H, W, 3))
    for x, y, c in boxes:
        img[y:y + CH, x:x + CW] = c
    for x0, y0, x1, y1 in frames:   # a framed table: a 6 px line, white inside
        for ys, xs in ((slice(y0, y0 + 6), slice(x0, x1)), (slice(y1 - 6, y1), slice(x0, x1)), (slice(y0, y1), slice(x0, x0 + 6)), (slice(y0, y1), slice(x1 - 6, x1))):
            img[ys, xs] = 30
    return img.clip(0, 255).astype(np.uint8)


def boxes_of(img):
    return docfind.photos_on_page(img)


def near(box, x, y):
    return abs(box[0] - x) < 0.02 * W and abs(box[1] - y) < 0.02 * H and abs(box[2] - x - CW) < 0.02 * W and abs(box[3] - y - CH) < 0.02 * H


def test_two_sides_one_above_the_other():
    got = boxes_of(page([(740, 500, (170, 140, 120)), (740, 1400, (120, 130, 150))]))
    assert len(got) == 2 and near(got[0], 740, 500) and near(got[1], 740, 1400), got


def test_two_sides_side_by_side():
    got = boxes_of(page([(150, 500, (170, 140, 120)), (1290, 500, (120, 130, 150))]))
    assert len(got) == 2 and near(got[0], 150, 500) and near(got[1], 1290, 500), got


def test_framed_tables_and_a_pale_card_are_no_photos():
    small = lambda img: cv2.resize(img, (round(W * 300 / H), 300), interpolation=cv2.INTER_AREA)
    assert docfind.solid_blocks(small(page([], [(120, 350, 2360, 1400), (120, 1580, 2360, 3150)]))) == []
    assert docfind.solid_blocks(small(page([(740, 500, (246, 246, 246))]))) == []


def test_a_phone_screenshot_is_the_content_between_its_bars():
    """owner, 2026-12-17: a visa sent in a chat came out as the chat's two bars (docfind.screen_bars,
    the phone's copy pictures.ts screenBars)."""
    sw, sh = 1080, 2412
    img = np.full((sh, sw, 3), 250, np.uint8)
    img[:217] = 20                      # the status bar and the app's bar
    img[2123:] = 120                    # the reply bar
    img[2170:2290, 320:970] = 40
    img[720:960, 90:270] = (70, 80, 90)   # the holder's face on the document
    img[770:810, 320:970] = 60
    got = docfind.photos_on_page(img)
    assert len(got) == 1, got
    x0, y0, x1, y1 = got[0]
    assert x0 == 0 and x1 == sw and abs(y0 - 217) < 0.02 * sh and abs(y1 - 2123) < 0.02 * sh, got
    # a dark tall picture is no screenshot
    assert docfind.screen_bars(np.ones((300, 134), np.float32)) is None


def test_a_white_sheet_on_a_grey_chat_is_the_part():
    """owner, 2026-12-17: a printed visa shown on a chat's light-grey background is cut from the ministry's header
    down to the stamp and the date line — the whole white sheet, nothing of the chat's grey date strip around it
    (docfind.screen_sheet, the phone's copy pictures.ts screenSheet). A synthetic picture with the same layout."""
    sw, sh = 1080, 2412
    X, Y = lambda f: round(f * sw), lambda f: round(f * sh)
    sheet = (0.03, 0.165, 0.97, 0.85)

    def shot(bg, paper):
        img = np.full((sh, sw, 3), bg, np.uint8)
        img[:Y(0.09)] = 20                                         # the status bar and the app's bar
        img[Y(0.115):Y(0.14), X(0.4):X(0.6)] = 150                 # the chat's date on its grey strip
        img[Y(sheet[1]):Y(sheet[3]), X(sheet[0]):X(sheet[2])] = paper   # the white sheet
        for x0, y0, x1, y1, c in ((0.05, 0.17, 0.95, 0.215, (200, 225, 245)),   # the ministry's header band
                                  (0.1, 0.235, 0.9, 0.27, 40),                  # the barcode and 'Visa' band
                                  (0.08, 0.3, 0.3, 0.46, (90, 80, 70)),         # the face photo
                                  (0.35, 0.3, 0.9, 0.315, 60), (0.35, 0.36, 0.85, 0.375, 60), (0.1, 0.5, 0.9, 0.51, 70),
                                  (0.4, 0.6, 0.7, 0.7, (215, 230, 245)),        # the star watermark
                                  (0.2, 0.76, 0.6, 0.775, 50), (0.2, 0.79, 0.5, 0.8, 60),   # the Hebrew line, the date line
                                  (0.65, 0.76, 0.85, 0.835, (60, 70, 160))):    # the round stamp
            img[Y(y0):Y(y1), X(x0):X(x1)] = c
        img[Y(0.88):] = 120                                        # the reply bar
        img[Y(0.9):Y(0.95), X(0.3):X(0.9)] = 40
        return img

    got = docfind.photos_on_page(shot(232, 254))
    assert len(got) == 1, got
    x0, y0, x1, y1 = got[0]
    assert all(abs(v) < 0.02 for v in (x0 / sw - sheet[0], y0 / sh - sheet[1], x1 / sw - sheet[2], y1 / sh - sheet[3])), got
    # the content all white: the content between the bars, as before
    got = docfind.photos_on_page(shot(254, 254))
    assert len(got) == 1 and got[0][0] == 0 and got[0][2] == sw and abs(got[0][1] - Y(0.09)) < 0.02 * sh and abs(got[0][3] - Y(0.88)) < 0.02 * sh, got
    # the sheet no lighter than the chat: the content between the bars
    got = docfind.photos_on_page(shot(232, 232))
    assert len(got) == 1 and got[0][0] == 0 and got[0][2] == sw, got
