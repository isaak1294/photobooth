#!/usr/bin/env python3
"""
photobooth_print.py
===================
Sheet composition + CUPS print worker for a Canon SELPHY CP1500 driven
from a Raspberry Pi 5.

Design notes
------------
* The SELPHY "Postcard" media is 100 x 148 mm (3.94" x 5.83"), NOT a true
  4" x 6". At 300 DPI that is ~1181 x 1748 px. The exact page geometry is
  read from the installed PPD at runtime so the canvas always matches what
  CUPS/Gutenprint expects; the nominal values are only a fallback.
* Two identical strips are composed side by side on one sheet. One straight
  cut down the middle yields two ~50 x 148 mm strips. Printing a single
  strip on a half-blank sheet costs the same media for half the output.
* Composition is fully deterministic (exact pixels, no browser, no scaling).
  The job is handed to CUPS as a PDF whose MediaBox equals the page size,
  and submitted with print-scaling=none so nothing re-scales it.
* `cups` is imported lazily so the composition half of this module runs on a
  laptop with no printer attached.
* The strip's colours, caption and ornaments are a THEME (StripLayout preset in
  THEMES), picked per event with BOOTH_THEME / --theme. Geometry is shared.

Dependencies on the Pi:
    sudo apt install -y python3-pil python3-cups
"""

from __future__ import annotations

import argparse
import logging
import os
import queue
import re
import threading
import time
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Callable, Sequence

from PIL import Image, ImageDraw, ImageFont, ImageOps

log = logging.getLogger("booth.print")

# --------------------------------------------------------------------------
# Geometry
# --------------------------------------------------------------------------

DPI = 300
MM_PER_IN = 25.4

# Nominal SELPHY postcard media. Only used if the PPD cannot be read.
NOMINAL_SHEET_MM = (100.0, 148.0)

# IPP job states (RFC 8011). pycups exposes these as cups.IPP_JOB_*.
JOB_PENDING, JOB_HELD, JOB_PROCESSING = 3, 4, 5
JOB_STOPPED, JOB_CANCELED, JOB_ABORTED, JOB_COMPLETED = 6, 7, 8, 9
JOB_TERMINAL = {JOB_CANCELED, JOB_ABORTED, JOB_COMPLETED}

# Canon quotes ~41 s per postcard print. Anything past this is a stall.
SINGLE_PRINT_TIMEOUT_S = 150


def mm_to_px(value_mm: float) -> int:
    """Millimetres -> pixels at the working DPI."""
    return round(value_mm / MM_PER_IN * DPI)


def read_page_size_px(printer: str, page_size: str) -> tuple[int, int]:
    """
    Return the sheet size in pixels by parsing *PaperDimension out of the
    PPD CUPS generated for this queue. This is the single source of truth:
    if Gutenprint adds bleed for borderless output, the canvas grows to match
    and the composition still lands exactly where it should.
    """
    ppd = Path(f"/etc/cups/ppd/{printer}.ppd")
    if ppd.exists():
        pattern = re.compile(
            r'^\*PaperDimension\s+' + re.escape(page_size) + r'[^:]*:\s*"([\d.]+)\s+([\d.]+)"',
            re.MULTILINE,
        )
        match = pattern.search(ppd.read_text(errors="ignore"))
        if match:
            w_pt, h_pt = float(match.group(1)), float(match.group(2))
            size = (round(w_pt / 72 * DPI), round(h_pt / 72 * DPI))
            log.info("Page %s from PPD: %.2f x %.2f pt -> %d x %d px", page_size, w_pt, h_pt, *size)
            return size
        log.warning("PageSize %r not found in %s; falling back to nominal", page_size, ppd)
    else:
        log.warning("No PPD at %s; falling back to nominal page size", ppd)

    return mm_to_px(NOMINAL_SHEET_MM[0]), mm_to_px(NOMINAL_SHEET_MM[1])


# --------------------------------------------------------------------------
# Layout
# --------------------------------------------------------------------------


RGB = tuple[int, int, int]


@dataclass
class StripLayout:
    """All strip geometry in millimetres so it stays DPI-independent.

    The colour/text fields are the THEME. Presets live in THEMES below and are
    chosen with BOOTH_THEME (env) or --theme (CLI); the geometry defaults are
    shared by all of them."""

    photos: int = 4
    # Inset of photos and footer from the strip's left/right edges. Top and
    # bottom follow it unless set. This is the border you SEE on the finished
    # strip — what the printer crops off is SheetLayout's overscan, not this.
    outer_margin_mm: float = 2.5
    margin_top_mm: float | None = None
    margin_bottom_mm: float | None = None
    gutter_mm: float = 2.0
    # 18mm left most of the footer band as dead white: _fit_text shrinks the
    # caption until it fits the 530px cell width, which lands around 30px tall.
    # 10mm still clears the text and gives each of the four cells ~23px back.
    footer_mm: float = 10.0
    # Footer copy: the big line, and an optional small line under it.
    footer_text: str = "THE BOOTH  ·  2026"
    footer_subtext: str = ""
    background: RGB = (255, 255, 255)
    footer_colour: RGB = (25, 25, 25)
    footer_subcolour: RGB = (25, 25, 25)
    # Keyline drawn around each photo cell, 0 for none.
    cell_border_mm: float = 0.0
    cell_border_colour: RGB = (0, 0, 0)
    # Ornament drawn either side of the big footer line: "bolt", "star" or "".
    footer_ornament: str = ""
    ornament_colour: RGB = (255, 184, 28)
    # Logo filename (see find_asset) drawn in place of the big footer line,
    # recoloured to footer_colour through its alpha. The subtext still goes
    # under it. If the file can't be found the strip falls back to footer_text,
    # so keep a sensible title on logo themes too.
    footer_logo: str = ""


# UVic Vikes navy + gold. Approximations of the brand Pantones (2955 C / 1235 C),
# tuned so the gold still reads as gold on dye-sub rather than going mustard.
UVIC_NAVY: RGB = (0, 58, 112)
UVIC_GOLD: RGB = (255, 184, 28)
# POPFLASH — the booth's own brand (my-app/app/globals.css).
POP_YELLOW: RGB = (255, 222, 3)
POP_PINK: RGB = (255, 45, 149)
INK: RGB = (0, 0, 0)
PAPER: RGB = (255, 255, 255)
# INSPIRE UVic (inspireuvic.org): the site's slate header and teal accent.
INSPIRE_SLATE: RGB = (59, 83, 109)
INSPIRE_TEAL: RGB = (126, 190, 197)

# Keys are what the kiosk sends on each capture (app/kiosk/route.ts lists them
# for the picker) and what the print job carries; keep them stable. An unknown
# key falls back to BOOTH_THEME, so adding one here first is always safe.
THEMES: dict[str, StripLayout] = {
    # UVic Thunderfest: navy strip, gold keylines, bolts around the wordmark.
    # 14mm footer instead of 10 to fit the two-line lockup; each cell gives up
    # ~1mm of height for it.
    "thunderfest": StripLayout(
        footer_mm=14.0,
        footer_text="THUNDERFEST",
        footer_subtext="UVIC  ·  2026",
        background=UVIC_NAVY,
        footer_colour=UVIC_GOLD,
        footer_subcolour=PAPER,
        cell_border_mm=0.6,
        cell_border_colour=UVIC_GOLD,
        footer_ornament="bolt",
        ornament_colour=UVIC_GOLD,
    ),
    # Vikes colours the other way round: gold field, navy everything else.
    "vikes": StripLayout(
        footer_mm=14.0,
        footer_text="GO VIKES",
        footer_subtext="UVIC  ·  2026",
        background=UVIC_GOLD,
        footer_colour=UVIC_NAVY,
        footer_subcolour=UVIC_NAVY,
        cell_border_mm=0.6,
        cell_border_colour=UVIC_NAVY,
        footer_ornament="bolt",
        ornament_colour=UVIC_NAVY,
    ),
    # The booth's own look: yellow, black keylines, pink stars.
    "popflash": StripLayout(
        footer_mm=14.0,
        footer_text="POPFLASH",
        footer_subtext="YOUR PARTY. BUT LOUDER.",
        background=POP_YELLOW,
        footer_colour=INK,
        footer_subcolour=INK,
        cell_border_mm=0.6,
        cell_border_colour=INK,
        footer_ornament="star",
        ornament_colour=POP_PINK,
    ),
    # Black field, hairline white keylines, quiet caption.
    "midnight": StripLayout(
        footer_text="THE BOOTH  ·  2026",
        background=INK,
        footer_colour=PAPER,
        footer_subcolour=PAPER,
        cell_border_mm=0.4,
        cell_border_colour=PAPER,
    ),
    # INSPIRE UVic: slate field, teal keylines, their white tree logo over the
    # tagline. The logo needs more height than a text title, so the footer is
    # 20mm; each cell gives up ~1.5mm against the 14mm themes.
    "inspire": StripLayout(
        footer_mm=20.0,
        footer_text="INSPIRE",
        footer_subtext="STEM FOR SOCIAL IMPACT",
        background=INSPIRE_SLATE,
        footer_colour=PAPER,
        footer_subcolour=INSPIRE_TEAL,
        cell_border_mm=0.6,
        cell_border_colour=INSPIRE_TEAL,
        footer_logo="inspire-logo.png",
    ),
    # Plain white strip, dark caption. What the booth printed before themes.
    "classic": StripLayout(),
}
DEFAULT_THEME = "thunderfest"


def layout_for(name: str | None) -> StripLayout:
    """The layout for a theme key carried on a print job. Unknown or missing
    falls back to the event default — a strip in the wrong colours beats no
    strip, and the kiosk and this file can be deployed in either order."""
    if name is not None and name in THEMES:
        return _with_env_margin(THEMES[name])
    if name is not None:
        log.warning("unknown theme %r; using %s", name, os.environ.get("BOOTH_THEME", DEFAULT_THEME))
    return layout_from_env()


def layout_from_env() -> StripLayout:
    """The strip theme for this event: BOOTH_THEME, else the default. An
    unknown name is a loud failure at startup, not a white strip at 9pm."""
    name = os.environ.get("BOOTH_THEME", DEFAULT_THEME)
    try:
        return _with_env_margin(THEMES[name])
    except KeyError:
        raise SystemExit(f"BOOTH_THEME={name!r} is not one of: {', '.join(THEMES)}") from None


def _env_mm(names: Sequence[tuple[str, str]]) -> dict[str, float]:
    """{field: value} for each (ENV_VAR, field) pair whose variable is set. A
    value that isn't a number is a loud failure at startup."""
    values: dict[str, float] = {}
    for env, field_name in names:
        raw = os.environ.get(env)
        if not raw:
            continue
        try:
            values[field_name] = float(raw)
        except ValueError:
            raise SystemExit(f"{env}={raw!r} is not a number") from None
    return values


def _with_env_margin(layout: StripLayout) -> StripLayout:
    """Apply the margin overrides: BOOTH_OUTER_MARGIN_MM for the sides (and top
    and bottom unless they are set), BOOTH_MARGIN_TOP_MM, BOOTH_MARGIN_BOTTOM_MM.

    These are design choices — the visible border on the finished strip. Don't
    use them to dodge printer cropping: they apply at the centre cut too, so
    widening them for the paper edge leaves every strip off-centre once it's
    cut. Measured cropping goes in BOOTH_OVERSCAN_* (see sheet_layout_from_env)."""
    changes = _env_mm((
        ("BOOTH_OUTER_MARGIN_MM", "outer_margin_mm"),
        ("BOOTH_MARGIN_TOP_MM", "margin_top_mm"),
        ("BOOTH_MARGIN_BOTTOM_MM", "margin_bottom_mm"),
    ))
    return replace(layout, **changes) if changes else layout


@dataclass
class SheetLayout:
    """How strips are arranged on the physical sheet."""

    strips_per_sheet: int = 2          # 2 = duplicate + single centre cut
    draw_cut_marks: bool = True        # short ticks at the sheet edges only
    cut_mark_mm: float = 3.0
    # How much of the canvas the printer crops off each edge. Borderless dye-sub
    # OVERSCANS — it enlarges the image a few percent so colour reaches the
    # paper edge — and the bordered size clips to hard margins instead; either
    # way, and not necessarily evenly, that much never reaches the paper. Read
    # these straight off a `--calibrate` print. The strips are laid out inside
    # what survives, so their margins are measured from the real paper edge and
    # the cut marks land mid-paper.
    overscan_top_mm: float = 0.0
    overscan_bottom_mm: float = 0.0
    overscan_left_mm: float = 0.0
    overscan_right_mm: float = 0.0


def sheet_layout_from_env() -> SheetLayout:
    """The sheet layout with this printer's measured overscan from
    BOOTH_OVERSCAN_TOP_MM, _BOTTOM_MM, _LEFT_MM and _RIGHT_MM. Unset is 0."""
    return SheetLayout(**_env_mm((
        ("BOOTH_OVERSCAN_TOP_MM", "overscan_top_mm"),
        ("BOOTH_OVERSCAN_BOTTOM_MM", "overscan_bottom_mm"),
        ("BOOTH_OVERSCAN_LEFT_MM", "overscan_left_mm"),
        ("BOOTH_OVERSCAN_RIGHT_MM", "overscan_right_mm"),
    )))


def _load_font(size_px: int) -> ImageFont.FreeTypeFont:
    candidates = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    ]
    for path in candidates:
        if Path(path).exists():
            return ImageFont.truetype(path, size_px)
    return ImageFont.load_default()


def _fit_text(draw: ImageDraw.ImageDraw, text: str, max_width: int, start_px: int):
    """Largest font size at which `text` still fits inside max_width."""
    size = max(10, start_px)
    while size > 10:
        font = _load_font(size)
        box = draw.textbbox((0, 0), text, font=font)
        if box[2] - box[0] <= max_width:
            return font, box
        size -= 2
    font = _load_font(10)
    return font, draw.textbbox((0, 0), text, font=font)


def fill_cell(src: Image.Image, width: int, height: int) -> Image.Image:
    """Centre-crop to the cell aspect ratio, then resample. No distortion,
    no letterboxing — the classic photo-booth look."""
    return ImageOps.fit(
        src.convert("RGB"), (width, height), method=Image.LANCZOS, centering=(0.5, 0.5)
    )


def build_strip(
    photos: Sequence[Image.Image], width: int, height: int, layout: StripLayout
) -> Image.Image:
    """Compose one vertical strip at exactly (width x height) pixels."""
    if len(photos) < layout.photos:
        raise ValueError(f"need {layout.photos} photos, got {len(photos)}")

    margin = mm_to_px(layout.outer_margin_mm)
    top = mm_to_px(layout.margin_top_mm if layout.margin_top_mm is not None else layout.outer_margin_mm)
    bottom = mm_to_px(layout.margin_bottom_mm if layout.margin_bottom_mm is not None else layout.outer_margin_mm)
    gutter = mm_to_px(layout.gutter_mm)
    footer = mm_to_px(layout.footer_mm)
    n = layout.photos

    cell_w = width - 2 * margin
    usable_h = height - top - bottom - footer - gutter * (n - 1)
    cell_h = usable_h // n
    if cell_w <= 0 or cell_h <= 0:
        raise ValueError("strip margins/footer leave no room for photos")

    strip = Image.new("RGB", (width, height), layout.background)
    draw = ImageDraw.Draw(strip)
    border = mm_to_px(layout.cell_border_mm)
    for i, photo in enumerate(photos[:n]):
        y = top + i * (cell_h + gutter)
        # The keyline sits INSIDE the cell so the geometry above still holds;
        # the photo shrinks by the line width on each side.
        if border > 0:
            draw.rectangle([margin, y, margin + cell_w - 1, y + cell_h - 1], fill=layout.cell_border_colour)
        strip.paste(
            fill_cell(photo, cell_w - 2 * border, cell_h - 2 * border),
            (margin + border, y + border),
        )

    if layout.footer_text:
        _draw_footer(strip, draw, layout, width, height, bottom, footer, cell_w)
    return strip


def _draw_footer(
    strip: Image.Image,
    draw: ImageDraw.ImageDraw, layout: StripLayout, width: int, height: int, bottom: int, footer: int, cell_w: int
) -> None:
    """The caption band at the bottom of the strip: one big line, an optional
    small line, and optional lightning bolts flanking the big one."""
    top = height - bottom - footer
    has_sub = bool(layout.footer_subtext)

    logo = _load_logo(layout.footer_logo) if layout.footer_logo else None
    if logo is not None:
        _draw_logo_footer(strip, draw, layout, logo, width, top, footer, cell_w)
        return

    # Bolts take a square zone at each end of the band; the text fits between.
    bolt_h = int(footer * (0.62 if has_sub else 0.8))
    bolt_w = int(bolt_h * 0.55)
    bolt_pad = int(footer * 0.12)
    text_max = cell_w - (2 * (bolt_w + bolt_pad) if layout.footer_ornament else 0)

    title_start = int(footer * (0.42 if has_sub else 0.55))
    font, box = _fit_text(draw, layout.footer_text, text_max, title_start)
    text_w, text_h = box[2] - box[0], box[3] - box[1]

    if has_sub:
        sub_font, sub_box = _fit_text(draw, layout.footer_subtext, text_max, int(footer * 0.2))
        sub_w, sub_h = sub_box[2] - sub_box[0], sub_box[3] - sub_box[1]
        gap = int(footer * 0.08)
        block_h = text_h + gap + sub_h
    else:
        sub_font = sub_box = None
        sub_w = sub_h = gap = 0
        block_h = text_h

    block_top = top + (footer - block_h) // 2
    title_x = (width - text_w) // 2
    draw.text((title_x - box[0], block_top - box[1]), layout.footer_text, font=font, fill=layout.footer_colour)
    if sub_font is not None and sub_box is not None:
        draw.text(
            ((width - sub_w) // 2 - sub_box[0], block_top + text_h + gap - sub_box[1]),
            layout.footer_subtext,
            font=sub_font,
            fill=layout.footer_subcolour,
        )

    if layout.footer_ornament:
        # Centred on the title line, just outside it on both sides. A bolt is
        # mirrored on the right so the pair points inward.
        top_y = block_top + text_h // 2 - bolt_h // 2
        left_x = title_x - bolt_pad - bolt_w
        right_x = title_x + text_w + bolt_pad
        if layout.footer_ornament == "bolt":
            _draw_bolt(draw, left_x, top_y, bolt_w, bolt_h, layout.ornament_colour)
            _draw_bolt(draw, right_x, top_y, bolt_w, bolt_h, layout.ornament_colour, mirror=True)
        elif layout.footer_ornament == "star":
            _draw_star(draw, left_x + bolt_w // 2, top_y + bolt_h // 2, bolt_h // 2, layout.ornament_colour)
            _draw_star(draw, right_x + bolt_w // 2, top_y + bolt_h // 2, bolt_h // 2, layout.ornament_colour)
        else:
            raise ValueError(f"unknown footer_ornament {layout.footer_ornament!r}")


# Where footer logos are looked up, in order. On the Pi everything sits in one
# flat directory beside this file (deploy-to-pi.sh copies the logo there); in
# the repo the logo lives with the kiosk's assets, which is also what the
# frame previews show, so there is one copy of each logo.
_HERE = Path(__file__).resolve().parent
ASSET_DIRS = (_HERE, _HERE / "my-app" / "public" / "frames")


def find_asset(name: str) -> Path | None:
    for directory in ASSET_DIRS:
        path = directory / name
        if path.is_file():
            return path
    return None


_logo_cache: dict[str, Image.Image | None] = {}


def _load_logo(name: str) -> Image.Image | None:
    """The logo's alpha channel, trimmed to its visible pixels — it is used as a
    stencil, so the file's own colour doesn't matter. None (and one warning)
    when it's missing or unreadable: the strip then prints the text title."""
    if name not in _logo_cache:
        path = find_asset(name)
        mask = None
        if path is None:
            log.warning("footer logo %r not found in %s; printing the text title", name, [str(d) for d in ASSET_DIRS])
        else:
            try:
                with Image.open(path) as img:
                    rgba = img.convert("RGBA")
                alpha = rgba.getchannel("A")
                if alpha.getextrema() == (255, 255):
                    # No transparency: treat light pixels as the logo.
                    alpha = rgba.convert("L")
                box = alpha.getbbox()
                mask = alpha.crop(box) if box else None
            except OSError as exc:
                log.warning("footer logo %s unreadable (%s); printing the text title", path, exc)
        _logo_cache[name] = mask
    return _logo_cache[name]


def _draw_logo_footer(
    strip: Image.Image,
    draw: ImageDraw.ImageDraw,
    layout: StripLayout,
    logo: Image.Image, width: int, top: int, footer: int, cell_w: int
) -> None:
    """Logo centred in the band, recoloured to footer_colour, subtext under it."""
    pad = int(footer * 0.06)
    if layout.footer_subtext:
        sub_font, sub_box = _fit_text(draw, layout.footer_subtext, cell_w, int(footer * 0.11))
        sub_w, sub_h = sub_box[2] - sub_box[0], sub_box[3] - sub_box[1]
        gap = int(footer * 0.05)
    else:
        sub_font = sub_box = None
        sub_w = sub_h = gap = 0

    max_h = footer - 2 * pad - gap - sub_h
    scale = min(max_h / logo.height, cell_w / logo.width)
    size = (max(1, round(logo.width * scale)), max(1, round(logo.height * scale)))
    mask = logo.resize(size, Image.LANCZOS)

    block_top = top + (footer - (size[1] + gap + sub_h)) // 2
    ink = Image.new("RGB", size, layout.footer_colour)
    strip.paste(ink, ((width - size[0]) // 2, block_top), mask)
    if sub_font is not None and sub_box is not None:
        draw.text(
            ((width - sub_w) // 2 - sub_box[0], block_top + size[1] + gap - sub_box[1]),
            layout.footer_subtext,
            font=sub_font,
            fill=layout.footer_subcolour,
        )


# A lightning bolt in a unit box, top-left origin. Zig down-left, kick out to
# the right, zig down-left to the tip.
_BOLT_UNIT = [(0.62, 0.0), (0.12, 0.56), (0.44, 0.56), (0.30, 1.0), (0.92, 0.40), (0.56, 0.40), (0.78, 0.0)]


def _draw_star(draw: ImageDraw.ImageDraw, cx: int, cy: int, r: int, colour: RGB) -> None:
    """Five-point star, one point up, outer radius r."""
    import math

    points = []
    for i in range(10):
        radius = r if i % 2 == 0 else r * 0.42
        angle = math.radians(-90 + i * 36)
        points.append((cx + radius * math.cos(angle), cy + radius * math.sin(angle)))
    draw.polygon(points, fill=colour)


def _draw_bolt(
    draw: ImageDraw.ImageDraw, x: int, y: int, w: int, h: int, colour: RGB, mirror: bool = False
) -> None:
    points = [(x + (w * (1 - ux) if mirror else w * ux), y + h * uy) for ux, uy in _BOLT_UNIT]
    draw.polygon(points, fill=colour)


def build_sheet(
    photos: Sequence[Image.Image],
    sheet_px: tuple[int, int],
    strip_layout: StripLayout | None = None,
    sheet_layout: SheetLayout | None = None,
) -> Image.Image:
    """Compose the full printable sheet: N identical strips side by side."""
    strip_layout = strip_layout or StripLayout()
    sheet_layout = sheet_layout or SheetLayout()

    sheet_w, sheet_h = sheet_px
    # The part of the canvas that reaches paper. Everything outside it is bleed.
    left = mm_to_px(sheet_layout.overscan_left_mm)
    top = mm_to_px(sheet_layout.overscan_top_mm)
    visible_w = sheet_w - left - mm_to_px(sheet_layout.overscan_right_mm)
    visible_h = sheet_h - top - mm_to_px(sheet_layout.overscan_bottom_mm)
    column_w = visible_w // sheet_layout.strips_per_sheet

    strip = build_strip(photos, column_w, visible_h, strip_layout)

    # The bleed carries the strip background, so a crop a hair short of the
    # measured one shows more of the same colour rather than a white sliver.
    sheet = Image.new("RGB", (sheet_w, sheet_h), strip_layout.background)
    for i in range(sheet_layout.strips_per_sheet):
        sheet.paste(strip, (left + i * column_w, top))

    if sheet_layout.draw_cut_marks and sheet_layout.strips_per_sheet > 1:
        draw = ImageDraw.Draw(sheet)
        tick = mm_to_px(sheet_layout.cut_mark_mm)
        bottom = top + visible_h
        for i in range(1, sheet_layout.strips_per_sheet):
            x = left + i * column_w
            # Run each tick through the bleed from the canvas edge, so cut_mark_mm
            # of it is still on the paper after the crop.
            draw.line([(x, 0), (x, top + tick)], fill=(140, 140, 140), width=2)
            draw.line([(x, bottom - tick), (x, sheet_h)], fill=(140, 140, 140), width=2)

    return sheet


def build_calibration_sheet(
    sheet_px: tuple[int, int], max_mm: int = 8, legend: Sequence[str] = ()
) -> Image.Image:
    """Edge rulers for measuring overscan. Each side gets three rulers counting
    millimetres in from the image edge, ticked every half mm and numbered every
    mm. Print it on the booth's page size; the reading where the paper edge cuts
    a ruler is that side's overscan, and goes straight into
    BOOTH_OVERSCAN_<SIDE>_MM. Three per side because a sheet that feeds in
    crooked reads differently at each end, which no overscan setting can fix.
    The centre lines are for a fold test: fold the print in half and the line
    should land on the fold. Black on white so it reads under any light, and
    `legend` (page size, date) is printed in the middle so a print on the desk
    still says what produced it. Never apply overscan here — this is what
    measures it."""
    w, h = sheet_px
    sheet = Image.new("RGB", (w, h), (255, 255, 255))
    draw = ImageDraw.Draw(sheet)
    ink = (0, 0, 0)
    font = _load_font(mm_to_px(1.6))
    gap = mm_to_px(0.4)

    draw.line([(w // 2, 0), (w // 2, h)], fill=(170, 170, 170), width=2)
    draw.line([(0, h // 2), (w, h // 2)], fill=(170, 170, 170), width=2)

    def label(text: str, cx: float, cy: float) -> None:
        box = draw.textbbox((0, 0), text, font=font)
        draw.text((cx - (box[0] + box[2]) / 2, cy - (box[1] + box[3]) / 2), text, font=font, fill=ink)

    def ruler(side: str, along: int) -> None:
        """One ruler on `side`, centred `along` px down (left/right) or across
        (top/bottom) that edge. Whole-mm ticks are long and numbered, odd
        numbers on one side of the ruler and even on the other so neighbours
        never touch; half-mm ticks are short."""
        for step in range(1, 2 * max_mm + 1):
            mm, whole = step / 2, step % 2 == 0
            reach = mm_to_px(2.0 if whole else 1.0)
            width = 3 if whole else 2
            # Distance in from this side's edge, then the tick's coordinate.
            inset = mm / MM_PER_IN * DPI
            at = {"top": inset, "left": inset, "bottom": h - inset, "right": w - inset}[side]
            if side in ("top", "bottom"):
                draw.line([(along - reach, at), (along + reach, at)], fill=ink, width=width)
            else:
                draw.line([(at, along - reach), (at, along + reach)], fill=ink, width=width)
            if not whole:
                continue
            n = int(mm)
            sign = 1 if n % 2 else -1
            off = reach + gap + mm_to_px(0.8)
            if side in ("top", "bottom"):
                label(str(n), along + sign * off, at)
            else:
                label(str(n), at, along + sign * off)
        # Name the ruler just past its last tick, so a photo of the print says
        # which edge each reading came from.
        end = mm_to_px(max_mm + 2.2)
        name = side.upper()
        if side == "top":
            label(name, along, end)
        elif side == "bottom":
            label(name, along, h - end)
        elif side == "left":
            label(name, end + mm_to_px(1.5), along)
        else:
            label(name, w - end - mm_to_px(1.5), along)

    for frac in (0.2, 0.5, 0.8):
        ruler("top", round(w * frac))
        ruler("bottom", round(w * frac))
        ruler("left", round(h * frac))
        ruler("right", round(h * frac))

    lines = [
        "OVERSCAN CALIBRATION",
        "Read each ruler where the paper edge cuts it.",
        "That number is the side's overscan in mm.",
        *legend,
    ]
    title_font, body_font = _load_font(mm_to_px(2.6)), _load_font(mm_to_px(1.9))
    boxes = [draw.textbbox((0, 0), t, font=title_font if i == 0 else body_font) for i, t in enumerate(lines)]
    line_h = mm_to_px(3.6)
    block_w = max(b[2] - b[0] for b in boxes) + mm_to_px(4)
    top = h // 2 - mm_to_px(16) - (len(lines) * line_h) // 2
    # A white plate so the centre lines don't run through the text.
    draw.rectangle([w // 2 - block_w // 2, top - mm_to_px(2), w // 2 + block_w // 2, top + len(lines) * line_h + mm_to_px(1)], fill=(255, 255, 255))
    for i, (text, box) in enumerate(zip(lines, boxes)):
        draw.text(
            (w // 2 - (box[0] + box[2]) / 2, top + i * line_h - box[1]),
            text,
            font=title_font if i == 0 else body_font,
            fill=ink,
        )
    return sheet


def sheet_to_pdf(sheet: Image.Image, out_path: Path) -> Path:
    """
    Write a single-page PDF whose MediaBox equals the image size at DPI.
    Handing CUPS a PDF that already matches the page removes every
    opportunity for a filter to rescale or re-centre the artwork.
    """
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.convert("RGB").save(out_path, "PDF", resolution=float(DPI))
    return out_path


# --------------------------------------------------------------------------
# CUPS
# --------------------------------------------------------------------------


class PrinterBusy(Exception):
    """Raised when the printer needs a human (paper, ribbon, cover, jam)."""


@dataclass
class PrintService:
    printer: str = os.environ.get("BOOTH_PRINTER", "selphy")
    page_size: str = os.environ.get("BOOTH_PAGE_SIZE", "Postcard")
    copies: int = 1

    def _conn(self):
        import cups  # lazy: keeps composition usable off-device

        return cups.Connection()

    # ---- state -----------------------------------------------------------

    def printer_reasons(self) -> list[str]:
        attrs = self._conn().getPrinterAttributes(self.printer)
        reasons = attrs.get("printer-state-reasons", [])
        return [reasons] if isinstance(reasons, str) else list(reasons)

    def preflight(self) -> tuple[bool, str]:
        """Call this at the start of the event and between guests."""
        try:
            reasons = self.printer_reasons()
        except Exception as exc:  # cupsd down, printer removed, USB gone
            return False, f"cannot reach CUPS: {exc}"

        blocking = [r for r in reasons if r.endswith("-error") or r in {
            "media-empty", "media-needed", "media-jam", "cover-open",
            "marker-supply-empty", "offline-report", "paused",
        }]
        if blocking:
            return False, "; ".join(blocking)
        return True, "ready"

    # ---- submission ------------------------------------------------------

    def submit(self, pdf_path: Path, title: str = "booth-strip") -> int:
        options = {
            # Both spellings of the same choice. `media` is the IPP name and is
            # what the IPP queue understands; `PageSize` is the PPD option, and
            # is the one that reliably selects a ".Borderless" variant.
            "media": self.page_size,
            "PageSize": self.page_size,
            "print-scaling": "none",   # modern CUPS: do not fit/fill/scale
            "fit-to-page": "false",    # legacy filters honour this instead
            "copies": str(self.copies),
            "StpImageType": "Photo",   # Gutenprint: photographic rendering
        }
        job_id = self._conn().printFile(self.printer, str(pdf_path), title, options)
        log.info("submitted job %s (%s)", job_id, pdf_path.name)
        return job_id

    def wait(self, job_id: int, timeout_s: int = SINGLE_PRINT_TIMEOUT_S) -> str:
        """Block until the job finishes. Raises PrinterBusy on a stall."""
        conn = self._conn()
        deadline = time.monotonic() + timeout_s
        last_state = None

        while time.monotonic() < deadline:
            attrs = conn.getJobAttributes(job_id)
            state = attrs.get("job-state")
            if state != last_state:
                log.info("job %s state=%s", job_id, state)
                last_state = state

            if state == JOB_COMPLETED:
                return "completed"
            if state in {JOB_CANCELED, JOB_ABORTED}:
                raise PrinterBusy(f"job {job_id} ended in state {state}")
            if state in {JOB_HELD, JOB_STOPPED}:
                raise PrinterBusy("; ".join(self.printer_reasons()) or f"state {state}")

            time.sleep(1.0)

        # Timed out: pull the job so it cannot silently print later.
        try:
            conn.cancelJob(job_id)
        except Exception:
            pass
        raise PrinterBusy(f"job {job_id} exceeded {timeout_s}s — stalled")

    # ---- recovery --------------------------------------------------------

    def resume(self) -> None:
        """Re-enable a queue CUPS stopped on a transient backend failure.
        Deliberately does NOT clear consumable faults — those need a human."""
        self._conn().enablePrinter(self.printer)

    def needs_operator(self) -> bool:
        return any(
            r.startswith(("media-empty", "media-needed", "media-jam",
                          "cover-open", "marker-supply"))
            for r in self.printer_reasons()
        )


# --------------------------------------------------------------------------
# Worker: capture must never block on a 41-second print
# --------------------------------------------------------------------------


@dataclass
class PrintTask:
    photo_paths: list[Path]
    session_id: str
    # The burst these frames came from. One press of "Take 4 photos" is one
    # burst is one sheet.
    burst_id: str = ""
    # Carried so the status callback can report to Convex without a lookup.
    token: str = ""
    strip_layout: StripLayout = field(default_factory=layout_from_env)
    sheet_layout: SheetLayout = field(default_factory=sheet_layout_from_env)
    attempts: int = 0

    @property
    def job_key(self) -> str:
        """Spool filename stem. Keyed on the BURST, not the session: a guest who
        takes a second round of photos would otherwise overwrite the first
        sheet's PDF while it was still being printed."""
        return self.burst_id or self.session_id


class PrintWorker(threading.Thread):
    """
    Single background thread owning the printer. The UI thread only ever
    calls enqueue(); everything slow, retryable, or failure-prone happens
    here, and status flows back through on_status for the kiosk/Convex.

    NAMING: this subclasses threading.Thread, which keeps private state on the
    instance and does not guard against subclasses. Python 3.13 stores the
    native thread handle as `self._handle`, and older versions have a
    `_stop()` method that join() calls — so a method named `_handle` or an
    attribute named `_stop` here is silently shadowed the moment start() runs
    ("'_thread._ThreadHandle' object is not callable", on every job). Keep
    every name in this class off Thread's namespace: nothing named _handle,
    _stop, _started, _target, _args, _kwargs, _name, _ident, _daemonic.
    """

    MAX_ATTEMPTS = 3

    def __init__(
        self,
        service: PrintService,
        spool_dir: Path = Path("/var/tmp/booth"),
        on_status: Callable[[PrintTask, str, str], None] | None = None,
        # ~41s per sheet, so this is the queue's depth in MINUTES: 8 sheets is
        # about 5 minutes of backlog. The old default of 20 was nearly 14
        # minutes — a guest queued that deep has left the venue, and the sheet
        # prints to nobody. Reject beyond this instead: the phone gallery is the
        # primary deliverable, so "your photos are on your phone" is a fine
        # answer and the printer stays inside a human attention span.
        max_pending: int = 8,
    ):
        super().__init__(daemon=True, name="print-worker")
        self.service = service
        self.spool_dir = spool_dir
        self.on_status = on_status or (lambda task, state, detail: None)
        self.q: queue.Queue[PrintTask | None] = queue.Queue(maxsize=max_pending)
        self._sheet_px: tuple[int, int] | None = None
        self._stopping = threading.Event()

    @property
    def sheet_px(self) -> tuple[int, int]:
        if self._sheet_px is None:
            self._sheet_px = read_page_size_px(self.service.printer, self.service.page_size)
        return self._sheet_px

    def enqueue(self, task: PrintTask) -> bool:
        """Non-blocking. Returns False if the queue is full — show the guest
        a 'printer is catching up' message instead of silently dropping."""
        try:
            self.q.put_nowait(task)
            self.on_status(task, "queued", f"{self.q.qsize()} ahead")
            return True
        except queue.Full:
            self.on_status(task, "rejected", "print queue full")
            return False

    def stop(self) -> None:
        self._stopping.set()
        self.q.put(None)

    def run(self) -> None:
        while not self._stopping.is_set():
            task = self.q.get()
            if task is None:
                break
            try:
                self._process(task)
            except Exception as exc:
                # Anything _process didn't expect — a corrupt JPEG, a short frame
                # set, a full disk. This MUST still emit a terminal status: the
                # caller uses it to retire the job, and a job that never reaches
                # a terminal state is retried on every restart forever.
                log.exception("unhandled error on burst %s", task.job_key)
                self.on_status(task, "failed", f"{type(exc).__name__}: {exc}"[:300])
            finally:
                self.q.task_done()

    def _process(self, task: PrintTask) -> None:
        self.on_status(task, "composing", "")
        photos = [Image.open(p) for p in task.photo_paths]
        sheet = build_sheet(photos, self.sheet_px, task.strip_layout, task.sheet_layout)
        pdf = sheet_to_pdf(sheet, self.spool_dir / f"{task.job_key}.pdf")
        # Keep a flat preview for the kiosk screen / phone gallery.
        sheet.save(self.spool_dir / f"{task.job_key}.jpg", quality=92)

        # Outer loop: a consumable fault parks the task until a human reloads,
        # then the attempt budget starts over. This used to be recursion —
        # _park() called _process() — which added a stack frame per ribbon change
        # and would grow without bound over a long event.
        while not self._stopping.is_set():
            outcome = self._print_with_retries(task, pdf)
            if outcome != "parked":
                return
            if not self._await_operator(task):
                return
            task.attempts = 0

    def _print_with_retries(self, task: PrintTask, pdf: Path) -> str:
        """One budget of attempts. Returns 'printed', 'failed', or 'parked'
        (consumables are out and only a human can clear it)."""
        while task.attempts < self.MAX_ATTEMPTS and not self._stopping.is_set():
            task.attempts += 1
            ok, detail = self.service.preflight()
            if not ok:
                self.on_status(task, "blocked", detail)
                if self.service.needs_operator():
                    # Paper or ribbon: park the task, do not burn retries.
                    return "parked"
                self.service.resume()
                time.sleep(3)
                continue

            try:
                job_id = self.service.submit(pdf, title=f"booth-{task.job_key}")
                self.on_status(task, "printing", f"job {job_id}")
                self.service.wait(job_id)
                self.on_status(task, "printed", "")
                return "printed"
            except PrinterBusy as exc:
                log.warning("attempt %s/%s failed: %s", task.attempts, self.MAX_ATTEMPTS, exc)
                self.on_status(task, "retrying", str(exc))
                if self.service.needs_operator():
                    return "parked"
                self.service.resume()
                time.sleep(2 * task.attempts)  # linear backoff

        if self._stopping.is_set():
            return "failed"
        self.on_status(task, "failed", "gave up after retries")
        return "failed"

    def _await_operator(self, task: PrintTask) -> bool:
        """Block until someone reloads paper or ribbon. Returns False if the
        worker is shutting down instead. The whole queue stalls here on purpose —
        there is one printer, so nothing behind this task could print anyway."""
        self.on_status(task, "waiting-operator", "; ".join(self.service.printer_reasons()))
        while not self._stopping.is_set():
            time.sleep(5)
            if not self.service.needs_operator():
                self.service.resume()
                self.on_status(task, "queued", "resumed after reload")
                return True
        return False


# --------------------------------------------------------------------------
# CLI / smoke test
# --------------------------------------------------------------------------


def _placeholder(i: int, size=(1200, 800)) -> Image.Image:
    """Synthetic frame so the layout can be checked without a camera."""
    img = Image.new("RGB", size, (245, 245, 245))
    draw = ImageDraw.Draw(img)
    for y in range(size[1]):
        shade = int(200 - 90 * y / size[1])
        draw.line([(0, y), (size[0], y)], fill=(shade, shade - 12 * i % 60, 210 - shade // 3))
    font = _load_font(160)
    draw.text((size[0] // 2 - 50, size[1] // 2 - 90), str(i + 1), font=font, fill=(255, 255, 255))
    return img


PREVIEW_WIDTH_PX = 360


def write_previews(out_dir: Path) -> None:
    """One strip per theme, with placeholder photos, at the nominal postcard
    geometry (no PPD, no overscan, no env margins) — what a guest picks from,
    not a calibration. Scaled down and saved as JPEG: the kiosk iPad is old."""
    out_dir.mkdir(parents=True, exist_ok=True)
    sheet_w, sheet_h = mm_to_px(NOMINAL_SHEET_MM[0]), mm_to_px(NOMINAL_SHEET_MM[1])
    strip_w = sheet_w // SheetLayout().strips_per_sheet
    for name, layout in THEMES.items():
        photos = [_placeholder(i) for i in range(layout.photos)]
        strip = build_strip(photos, strip_w, sheet_h, layout)
        size = (PREVIEW_WIDTH_PX, round(sheet_h * PREVIEW_WIDTH_PX / strip_w))
        path = out_dir / f"{name}.jpg"
        strip.resize(size, Image.LANCZOS).save(path, quality=88, optimize=True)
        print(f"preview: {path}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Compose (and optionally print) a booth sheet.")
    parser.add_argument("photos", nargs="*", type=Path, help="source frames, in order")
    parser.add_argument("--out", type=Path, default=Path("./sheet.pdf"))
    parser.add_argument("--printer", default=os.environ.get("BOOTH_PRINTER", "selphy"))
    parser.add_argument("--page-size", default=os.environ.get("BOOTH_PAGE_SIZE", "Postcard"))
    parser.add_argument("--strips", type=int, default=2)
    parser.add_argument(
        "--theme",
        choices=sorted(THEMES),
        default=os.environ.get("BOOTH_THEME", DEFAULT_THEME),
        help="strip theme (default: $BOOTH_THEME or %(default)s)",
    )
    parser.add_argument(
        "--calibrate",
        action="store_true",
        help="compose an overscan-calibration sheet instead of strips (print it on the booth's page size, "
        "read BOOTH_OVERSCAN_*_MM off it)",
    )
    parser.add_argument("--print", dest="do_print", action="store_true")
    parser.add_argument(
        "--previews",
        type=Path,
        metavar="DIR",
        help="write one preview strip per theme (DIR/<theme>.jpg) for the kiosk's frame preview, then exit. "
        "Re-run after changing THEMES: python3 photobooth_print.py --previews my-app/public/frames/previews",
    )
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

    if args.previews:
        write_previews(args.previews)
        return

    sheet_px = read_page_size_px(args.printer, args.page_size)
    if args.calibrate:
        legend = [
            f"{args.printer}  ·  {args.page_size}",
            f"{sheet_px[0]} x {sheet_px[1]} px  ·  {time.strftime('%Y-%m-%d %H:%M')}",
        ]
        sheet = build_calibration_sheet(sheet_px, legend=legend)
    else:
        # Same margin and overscan env vars the print agent honours, so a CLI
        # test print matches what the booth will produce.
        strip_layout = _with_env_margin(THEMES[args.theme])
        photos = (
            [Image.open(p) for p in args.photos]
            if args.photos
            else [_placeholder(i) for i in range(strip_layout.photos)]
        )
        sheet_layout = replace(sheet_layout_from_env(), strips_per_sheet=args.strips)
        sheet = build_sheet(photos, sheet_px, strip_layout, sheet_layout)
        # The CLI can't read /etc/booth.env (root-only), so a test print run
        # without the variables in the shell silently uses zero. Say so.
        print(
            f"overscan mm: top={sheet_layout.overscan_top_mm} bottom={sheet_layout.overscan_bottom_mm} "
            f"left={sheet_layout.overscan_left_mm} right={sheet_layout.overscan_right_mm}"
            " (from BOOTH_OVERSCAN_* in this shell, not /etc/booth.env)"
        )
    pdf = sheet_to_pdf(sheet, args.out)
    sheet.save(args.out.with_suffix(".png"))
    print(f"sheet: {sheet.size[0]} x {sheet.size[1]} px -> {pdf}")

    if args.do_print:
        service = PrintService(printer=args.printer, page_size=args.page_size)
        ok, detail = service.preflight()
        if not ok:
            raise SystemExit(f"printer not ready: {detail}")
        job = service.submit(pdf)
        print("result:", service.wait(job))


if __name__ == "__main__":
    main()
