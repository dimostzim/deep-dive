// The shared Nature figure style for computed cards: one source of truth for the constants,
// the SVG stylesheet, the board's Python helper module (python/lib/figure_style.py), and the
// card checker.

import { CARD_WIDTHS, type CardWidth } from "../shared/api.ts";

/** Marks a computed card's <svg> as built with the shared Nature figure style. */
export const FIGURE_STYLE_ID = "deep-dive-nature-v2";
/** Folder inside the board's python/ folder that holds the shared Python modules, outside python/env. */
export const FIGURE_STYLE_LIB_FOLDER = "lib";
/** Name of the shared Python module importable from python/python. */
export const FIGURE_STYLE_MODULE = "figure_style";

/** Whether a package name in a card record names the board's own figure style module, which no package index has. */
export function namesFigureStyleModule(packageName: string): boolean {
  return packageName.trim().toLowerCase().replace(/[-_.]+/g, "-") === FIGURE_STYLE_MODULE.replace(/_/g, "-");
}

/**
 * Standard SVG canvas widths (in SVG user units, ~1 display px on a 4-column desktop board) for each card width (1..4).
 * Sizing the figure's coordinate width to match its card keeps axis and label text at a consistent, readable on-screen size.
 */
export const CARD_FIGURE_WIDTHS: Readonly<Record<CardWidth, number>> = {
  1: 300,
  2: 650,
  3: 1000,
  4: 1350,
};

/** Default SVG canvas heights for each card width when no explicit height is given. */
export const DEFAULT_FIGURE_HEIGHTS: Readonly<Record<CardWidth, number>> = {
  1: 220,
  2: 320,
  3: 400,
  4: 460,
};

/** Allowed relative deviation of a figure's viewBox width around its card width's standard canvas width (±20%). */
export const FIGURE_WIDTH_TOLERANCE_RATIO = 0.2;
export const MIN_FIGURE_HEIGHT = 80;
export const MAX_FIGURE_HEIGHT = 960;
/** Prevents absurdly tall narrow figures while allowing tall single-column plots (up to 300 x 600). */
export const MAX_FIGURE_ASPECT_RATIO = 2.0;

export const FIGURE_FONT_FAMILY = "Arial, Helvetica, sans-serif";
export const MIN_TEXT_PX = 10;
export const MAX_TEXT_PX = 14;
export const TEXT_PX = 12;
export const TICK_LABEL_PX = 11;
export const AXIS_LABEL_PX = 13;
export const PANEL_LABEL_PX = 15;

export const FIGURE_BACKGROUND = "#ffffff";
export const FIGURE_TEXT_COLOUR = "#000000";

/** Colour-blind-safe palette of Wong (2011), Nature Methods 8:441. */
export const WONG_PALETTE = {
  black: "#000000",
  orange: "#e69f00",
  sky_blue: "#56b4e9",
  bluish_green: "#009e73",
  yellow: "#f0e442",
  blue: "#0072b2",
  vermillion: "#d55e00",
  reddish_purple: "#cc79a7",
} as const;

/** Default series colour order: high-contrast Wong (2011) colours, keeping yellow last. */
export const WONG_SERIES_COLOURS: readonly string[] = [
  WONG_PALETTE.blue,
  WONG_PALETTE.orange,
  WONG_PALETTE.bluish_green,
  WONG_PALETTE.reddish_purple,
  WONG_PALETTE.sky_blue,
  WONG_PALETTE.vermillion,
  WONG_PALETTE.black,
  WONG_PALETTE.yellow,
];

/** The one style of every card. The window sets data-theme="light" and data-enlarged="true" on the card's root. */
export const CARD_STYLE = `
:root { color-scheme: dark; --text: #edf0f5; --muted: #a1a8b5; --surface: #272b32; --accent: #6cb0ff; }
:root[data-theme="light"] { color-scheme: light; --text: #1f1d1a; --muted: #686157; --surface: #fbf9f3; --accent: #1b4ed8; }
body { margin: 0; padding: 14px 16px 16px; background: var(--surface); color: var(--text);
  font: 14.5px/1.52 "Inter Variable", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
code, pre { font-family: ui-monospace, "SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace; }
.figure { background: #ffffff; border-radius: 8px; padding: 8px; position: relative; }
:root[data-theme="light"] .figure { box-shadow: inset 0 0 0 1px rgba(31, 29, 26, 0.08); }
.figure svg, .figure img { display: block; width: 100%; height: auto; font-family: Arial, Helvetica, sans-serif; }
:root[data-enlarged="true"] .figure img { width: auto; max-width: 100%; max-height: none; height: auto; margin: 0 auto; object-fit: contain; }
.figure.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: center; }
.figure.row img { width: auto; min-width: 0; flex: 1 1 140px; max-width: 100%; max-height: 220px; object-fit: contain; }
:root[data-enlarged="true"] .figure.row { flex-wrap: wrap; gap: 12px; align-items: flex-start; }
:root[data-enlarged="true"] .figure.row img { flex: 0 1 auto; width: auto; max-width: 100%; max-height: none; margin: 0; object-fit: contain; }
h1 { margin: 12px 0 4px; font-size: 16px; font-weight: 600; line-height: 1.35; letter-spacing: -0.012em; }
p { margin: 0; color: var(--muted); line-height: 1.52; }
ul, ol { margin: 0; padding-left: 18px; color: var(--muted); line-height: 1.52; }
p + p, p + ul, p + ol, ul + p, ol + p, li + li { margin-top: 6px; }
h1:first-child { margin-top: 0; }
a { color: var(--accent); }
`;

/** Earlier canonical CARD_STYLE versions still accepted by the card checker on pre-existing boards. */
export const LEGACY_CARD_STYLES: readonly string[] = [
  `
:root { color-scheme: dark; --text: #edf0f5; --muted: #a1a8b5; --surface: #272b32; --accent: #6cb0ff; }
:root[data-theme="light"] { color-scheme: light; --text: #1f1d1a; --muted: #686157; --surface: #fbf9f3; --accent: #1b4ed8; }
body { margin: 0; padding: 14px 16px 16px; background: var(--surface); color: var(--text);
  font: 14.5px/1.52 "Inter Variable", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
code, pre { font-family: ui-monospace, "SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace; }
.figure { background: #ffffff; border-radius: 8px; padding: 8px; position: relative; }
:root[data-theme="light"] .figure { box-shadow: inset 0 0 0 1px rgba(31, 29, 26, 0.08); }
.figure svg, .figure img { display: block; width: 100%; height: auto; font-family: Arial, Helvetica, sans-serif; }
:root[data-enlarged="true"] .figure img { width: auto; max-width: 100%; max-height: none; height: auto; margin: 0 auto; object-fit: contain; }
.figure.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: center; }
.figure.row img { width: auto; min-width: 0; flex: 1 1 140px; max-width: 100%; max-height: 220px; object-fit: contain; }
:root[data-enlarged="true"] .figure.row { flex-wrap: wrap; gap: 12px; align-items: flex-start; }
:root[data-enlarged="true"] .figure.row img { flex: 0 1 auto; width: auto; max-width: 100%; max-height: none; margin: 0; object-fit: contain; }
h1 { margin: 12px 0 4px; font-size: 16px; font-weight: 600; line-height: 1.35; letter-spacing: -0.012em; }
p { margin: 0; color: var(--muted); line-height: 1.52; }
a { color: var(--accent); }
`,
  `
:root { color-scheme: dark; --text: #edf0f5; --muted: #a1a8b5; --surface: #272b32; --accent: #6cb0ff; }
:root[data-theme="light"] { color-scheme: light; --text: #1f1d1a; --muted: #686157; --surface: #fbf9f3; --accent: #1b4ed8; }
body { margin: 0; padding: 12px 14px 14px; background: var(--surface); color: var(--text);
  font: 13.5px/1.48 -apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif; }
.figure { background: #ffffff; border-radius: 8px; padding: 8px; position: relative; }
:root[data-theme="light"] .figure { box-shadow: inset 0 0 0 1px rgba(31, 29, 26, 0.08); }
.figure svg, .figure img { display: block; width: 100%; height: auto; font-family: Arial, Helvetica, sans-serif; }
:root[data-enlarged="true"] .figure img { width: auto; max-width: 100%; max-height: none; height: auto; margin: 0 auto; object-fit: contain; }
.figure.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: center; }
.figure.row img { width: auto; min-width: 0; flex: 1 1 140px; max-width: 100%; max-height: 220px; object-fit: contain; }
:root[data-enlarged="true"] .figure.row { flex-wrap: wrap; gap: 12px; align-items: flex-start; }
:root[data-enlarged="true"] .figure.row img { flex: 0 1 auto; width: auto; max-width: 100%; max-height: none; margin: 0; object-fit: contain; }
h1 { margin: 10px 0 2px; font-size: 13.5px; font-weight: 600; }
p { margin: 0; color: var(--muted); }
a { color: var(--accent); }
`,
  `
:root { color-scheme: dark; --text: #edf0f5; --muted: #a1a8b5; --surface: #272b32; --accent: #6cb0ff; }
:root[data-theme="light"] { color-scheme: light; --text: #1f1d1a; --muted: #686157; --surface: #fbf9f3; --accent: #1b4ed8; }
body { margin: 0; padding: 12px 14px 14px; background: var(--surface); color: var(--text);
  font: 13.5px/1.48 -apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif; }
.figure { background: #ffffff; border-radius: 8px; padding: 8px; position: relative; }
:root[data-theme="light"] .figure { box-shadow: inset 0 0 0 1px rgba(31, 29, 26, 0.08); }
.figure svg, .figure img { display: block; width: 100%; height: auto; font-family: Arial, Helvetica, sans-serif; }
:root[data-enlarged="true"] .figure img { width: auto; max-width: 100%; max-height: 72vh; height: auto; margin: 0 auto; object-fit: contain; }
.figure.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: center; }
.figure.row img { width: auto; min-width: 0; flex: 1 1 140px; max-width: 100%; max-height: 220px; object-fit: contain; }
:root[data-enlarged="true"] .figure.row { flex-wrap: wrap; gap: 12px; align-items: flex-start; }
:root[data-enlarged="true"] .figure.row img { flex: 0 1 auto; width: auto; max-width: 100%; max-height: 68vh; margin: 0; object-fit: contain; }
h1 { margin: 10px 0 2px; font-size: 13.5px; font-weight: 600; }
p { margin: 0; color: var(--muted); }
a { color: var(--accent); }
`,
  `
:root { color-scheme: dark; --text: #edf0f5; --muted: #a1a8b5; --surface: #272b32; --accent: #6cb0ff; }
:root[data-theme="light"] { color-scheme: light; --text: #1f1d1a; --muted: #686157; --surface: #fbf9f3; --accent: #1b4ed8; }
body { margin: 0; padding: 12px 14px 14px; background: var(--surface); color: var(--text);
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif; }
.figure { background: #ffffff; border-radius: 6px; padding: 8px; position: relative; }
:root[data-theme="light"] .figure { box-shadow: inset 0 0 0 1px #e8e1d5; }
.figure svg, .figure img { display: block; width: 100%; height: auto; font-family: Arial, Helvetica, sans-serif; }
.figure.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: center; }
.figure.row img { width: auto; min-width: 0; flex: 1 1 140px; max-width: 100%; max-height: 220px; object-fit: contain; }
:root[data-enlarged="true"] .figure.row { flex-wrap: wrap; gap: 12px; align-items: flex-start; }
:root[data-enlarged="true"] .figure.row img { flex: 1 1 360px; max-width: 100%; max-height: none; }
h1 { margin: 10px 0 2px; font-size: 13px; font-weight: 600; }
p { margin: 0; color: var(--muted); }
a { color: var(--accent); }
`,
  `
:root { color-scheme: dark; --text: #e4e7ec; --muted: #98a2b3; --surface: #16181c; --accent: #6ea8ff; }
:root[data-theme="light"] { color-scheme: light; --text: #1c1f24; --muted: #5b6472; --surface: #ffffff; --accent: #1f5fcc; }
body { margin: 0; padding: 12px 14px 14px; background: var(--surface); color: var(--text);
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif; }
.figure { background: #ffffff; border-radius: 6px; padding: 8px; position: relative; }
.figure svg, .figure img { display: block; width: 100%; height: auto; font-family: Arial, Helvetica, sans-serif; }
.figure.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: center; }
.figure.row img { width: auto; min-width: 0; flex: 1 1 140px; max-width: 100%; max-height: 220px; object-fit: contain; }
:root[data-enlarged="true"] .figure.row { flex-wrap: wrap; gap: 12px; align-items: flex-start; }
:root[data-enlarged="true"] .figure.row img { flex: 1 1 360px; max-width: 100%; max-height: none; }
h1 { margin: 10px 0 2px; font-size: 13px; font-weight: 600; }
p { margin: 0; color: var(--muted); }
a { color: var(--accent); }
`,
  `
:root { color-scheme: dark; --text: #e4e7ec; --muted: #98a2b3; --surface: #16181c; --accent: #6ea8ff; }
:root[data-theme="light"] { color-scheme: light; --text: #1c1f24; --muted: #5b6472; --surface: #ffffff; --accent: #1f5fcc; }
body { margin: 0; padding: 12px 14px 14px; background: var(--surface); color: var(--text);
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif; }
.figure { background: #ffffff; border-radius: 6px; padding: 8px; position: relative; }
.figure svg, .figure img { display: block; width: 100%; height: auto; font-family: Arial, Helvetica, sans-serif; }
.figure.row { display: flex; gap: 8px; align-items: center; }
.figure.row img { width: auto; min-width: 0; flex: 1 1 0; max-height: 160px; object-fit: contain; }
h1 { margin: 10px 0 2px; font-size: 13px; font-weight: 600; }
p { margin: 0; color: var(--muted); }
a { color: var(--accent); }
`,
];

/** Collapses runs of whitespace outside quoted strings without changing quoted strings. */
export function normaliseCssWhitespace(css: string): string {
  let result = "";
  let quote: '"' | "'" | undefined;
  let pendingSpace = false;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]!;
    if (quote !== undefined) {
      result += ch;
      if (ch === "\\" && i + 1 < css.length) {
        result += css[++i]!;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (pendingSpace && result.length > 0) result += " ";
      pendingSpace = false;
      quote = ch;
      result += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && result.length > 0) result += " ";
    pendingSpace = false;
    result += ch;
  }
  return result;
}

/**
 * Shared SVG stylesheet embedded in every computed card's <svg>.
 * Because the figure viewBox uses 1 SVG user unit ≈ 1 display px at the card's width,
 * CSS `px` lengths inside the SVG render at a consistent, readable on-screen size across
 * card widths 1–4; setting font-size on `svg` lets presentation attributes on <g> or <text>
 * override it cleanly while keeping text black.
 */
export const FIGURE_SVG_STYLE = `svg { font-family: ${FIGURE_FONT_FAMILY}; font-size: ${TEXT_PX}px; }
text { fill: ${FIGURE_TEXT_COLOUR}; }
.panel-label { font-size: ${PANEL_LABEL_PX}px; font-weight: 700; font-style: normal; }
.tick-label { font-size: ${TICK_LABEL_PX}px; }
.axis-label { font-size: ${AXIS_LABEL_PX}px; }
.axis, .tick { stroke: ${FIGURE_TEXT_COLOUR}; stroke-width: 1; fill: none; stroke-linecap: square; }`;

/**
 * Wraps SVG body markup in a Nature-styled <svg> sized to match `cardWidth` (1..4).
 * Used by fake cards and tests so they stay aligned with the shared figure style.
 */
export function buildStyledSvg(
  cardWidth: CardWidth,
  height: number,
  ariaLabel: string,
  innerSvg: string,
  width: number = CARD_FIGURE_WIDTHS[cardWidth],
): string {
  const escapedLabel = ariaLabel.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return `<svg xmlns="http://www.w3.org/2000/svg" data-figure-style="${FIGURE_STYLE_ID}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapedLabel}">
<style>${FIGURE_SVG_STYLE}</style>
<rect class="figure-background" x="0" y="0" width="${width}" height="${height}" fill="${FIGURE_BACKGROUND}"/>
${innerSvg}
</svg>`;
}

/**
 * Builds the Python module written to python/lib/figure_style.py before every run.
 * Uses only the Python standard library so it works with zero installed packages.
 */
export function createFigureStylePythonModule(): string {
  const paletteLines = Object.entries(WONG_PALETTE)
    .map(([name, hex]) => `    ${JSON.stringify(name)}: ${JSON.stringify(hex)},`)
    .join("\n");
  const seriesItems = WONG_SERIES_COLOURS.map((hex) => JSON.stringify(hex)).join(", ");
  const cardWidthTuple = CARD_WIDTHS.join(", ");
  const cardFigureWidthLines = CARD_WIDTHS.map((w) => `    ${w}: ${CARD_FIGURE_WIDTHS[w]}.0,`).join("\n");
  const defaultFigureHeightLines = CARD_WIDTHS.map((w) => `    ${w}: ${DEFAULT_FIGURE_HEIGHTS[w]}.0,`).join("\n");
  return `"""Shared Nature figure style for Deep Dive computed cards.

Written by Deep Dive before every run into python/lib/figure_style.py.
Uses only the Python standard library; 1 SVG user unit is ~1 display pixel
at the matching board card width (1..4).
"""

from __future__ import annotations

from html import escape
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
from typing import Callable, Iterable, Sequence
import xml.etree.ElementTree as ET

STYLE_ID = ${JSON.stringify(FIGURE_STYLE_ID)}
FONT_FAMILY = ${JSON.stringify(FIGURE_FONT_FAMILY)}

CARD_WIDTHS = (${cardWidthTuple})
CARD_FIGURE_WIDTHS = {
${cardFigureWidthLines}
}
DEFAULT_FIGURE_HEIGHTS = {
${defaultFigureHeightLines}
}
FIGURE_WIDTH_TOLERANCE_RATIO = ${FIGURE_WIDTH_TOLERANCE_RATIO}
MIN_FIGURE_HEIGHT = ${MIN_FIGURE_HEIGHT}.0
MAX_FIGURE_HEIGHT = ${MAX_FIGURE_HEIGHT}.0
MAX_FIGURE_ASPECT_RATIO = ${MAX_FIGURE_ASPECT_RATIO}

MIN_TEXT_PX = ${MIN_TEXT_PX}.0
MAX_TEXT_PX = ${MAX_TEXT_PX}.0
TEXT_PX = ${TEXT_PX}.0
TICK_LABEL_PX = ${TICK_LABEL_PX}.0
AXIS_LABEL_PX = ${AXIS_LABEL_PX}.0
PANEL_LABEL_PX = ${PANEL_LABEL_PX}.0

BACKGROUND = ${JSON.stringify(FIGURE_BACKGROUND)}
TEXT_COLOUR = ${JSON.stringify(FIGURE_TEXT_COLOUR)}
NEUTRAL_COLOUR = ${JSON.stringify(FIGURE_TEXT_COLOUR)}
NEUTRAL_OPACITY = 0.35

PALETTE = {
${paletteLines}
}
COLOURS = (${seriesItems})
_ALLOWED_COLOURS = frozenset((*PALETTE.values(), BACKGROUND))

SVG_STYLE = ${JSON.stringify(FIGURE_SVG_STYLE)}
CARD_STYLE = ${JSON.stringify(CARD_STYLE)}

_DIMENSION_TOLERANCE = 0.5
_MIN_TEXT_OPACITY = 0.55
_ALLOWED_FONT_FAMILIES = frozenset(("arial", "helvetica", "sans-serif"))
_FORBIDDEN_TAGS = frozenset(("filter", "pattern", "foreignobject"))
_FILTER_PRIMITIVE_RE = re.compile(r"^fe[a-z]")
_PANEL_LABEL_RE = re.compile(r"^[a-z]$")
_SCALE_TRANSFORM_RE = re.compile(r"\\b(?:scale|scalex|scaley|scale3d|matrix|matrix3d)\\s*\\(", re.I)
_IMPORTANT_RE = re.compile(r"!important\\b", re.I)
_FONT_SIZE_RE = re.compile(r"^(\\d+(?:\\.\\d+)?)(?:px)?$", re.I)
_SHORT_HEX_RE = re.compile(r"^#([0-9a-f])([0-9a-f])([0-9a-f])$")
_FULL_HEX_RE = re.compile(r"^#[0-9a-f]{6}$")
_RGB_RE = re.compile(r"^rgba?\\(\\s*(\\d{1,3})\\s*,\\s*(\\d{1,3})\\s*,\\s*(\\d{1,3})(?:\\s*,\\s*(\\d*\\.?\\d+))?\\s*\\)$")


def _validate_card_width(card_width: int) -> int:
    if isinstance(card_width, bool) or card_width not in CARD_WIDTHS:
        raise ValueError(f"card_width must be 1, 2, 3, or 4, got {card_width!r}")
    return int(card_width)


def colour(index: int) -> str:
    return COLOURS[index % len(COLOURS)]


def check_colour(value: str) -> str:
    normalised = value.strip().lower()
    if normalised == "#000" or normalised == "black":
        normalised = "#000000"
    elif normalised == "#fff" or normalised == "white":
        normalised = "#ffffff"
    if normalised not in _ALLOWED_COLOURS:
        raise ValueError(
            f"Colour {value!r} is not in the Wong (2011) palette or #ffffff: {sorted(_ALLOWED_COLOURS)}"
        )
    return normalised


def continuous_fill(
    value: float,
    vmin: float,
    vmax: float,
    hue: str = PALETTE["blue"],
    min_opacity: float = 0.08,
    max_opacity: float = 1.0,
) -> tuple[str, float]:
    """Maps a scalar value onto a single Wong hue with varying fill_opacity for heatmaps and densities."""
    hex_colour = check_colour(hue)
    if not (math.isfinite(value) and math.isfinite(vmin) and math.isfinite(vmax)) or vmax <= vmin:
        raise ValueError("continuous_fill requires finite value, vmin and vmax with vmax > vmin")
    if not (0.0 <= min_opacity <= max_opacity <= 1.0):
        raise ValueError("min_opacity and max_opacity must satisfy 0 <= min_opacity <= max_opacity <= 1")
    t = max(0.0, min(1.0, (value - vmin) / (vmax - vmin)))
    return hex_colour, round(min_opacity + t * (max_opacity - min_opacity), 3)


def linear_scale(domain_min: float, domain_max: float, range_min: float, range_max: float) -> Callable[[float], float]:
    if domain_max == domain_min:
        raise ValueError("domain_min and domain_max must differ")
    span = domain_max - domain_min
    out_span = range_max - range_min
    return lambda value: range_min + ((value - domain_min) / span) * out_span


def _fmt(value: float) -> str:
    if not math.isfinite(value):
        raise ValueError(f"Coordinate must be finite, got {value!r}")
    return f"{value:.2f}".rstrip("0").rstrip(".")


def _check_opacity(value: float, name: str) -> str:
    if not math.isfinite(value) or not (0.0 <= value <= 1.0):
        raise ValueError(f"{name} must be between 0 and 1, got {value!r}")
    return f"{value:.3f}".rstrip("0").rstrip(".")


def _tip_attr(tip: str | None) -> str:
    return f' data-tip="{escape(str(tip), quote=True)}"' if tip is not None else ""


class Figure:
    """Builds a Nature-styled SVG figure sized to match its board card width (1..4)."""

    def __init__(
        self,
        card_width: int = 1,
        height: float | None = None,
        aria_label: str = "",
        *,
        width: float | None = None,
    ) -> None:
        cw = _validate_card_width(card_width)
        nominal_w = CARD_FIGURE_WIDTHS[cw]
        resolved_w = nominal_w if width is None else float(width)
        min_w = nominal_w * (1.0 - FIGURE_WIDTH_TOLERANCE_RATIO)
        max_w = nominal_w * (1.0 + FIGURE_WIDTH_TOLERANCE_RATIO)
        if not math.isfinite(resolved_w) or resolved_w < min_w - _DIMENSION_TOLERANCE or resolved_w > max_w + _DIMENSION_TOLERANCE:
            raise ValueError(
                f"width {resolved_w!r} is outside {min_w:g}–{max_w:g} for a width-{cw} card (standard {nominal_w:g})"
            )
        resolved_h = DEFAULT_FIGURE_HEIGHTS[cw] if height is None else float(height)
        if not math.isfinite(resolved_h) or resolved_h < MIN_FIGURE_HEIGHT - _DIMENSION_TOLERANCE or resolved_h > MAX_FIGURE_HEIGHT + _DIMENSION_TOLERANCE:
            raise ValueError(f"height must be between {MIN_FIGURE_HEIGHT:g} and {MAX_FIGURE_HEIGHT:g}, got {resolved_h!r}")
        if resolved_h > resolved_w * MAX_FIGURE_ASPECT_RATIO + _DIMENSION_TOLERANCE:
            raise ValueError(f"height {resolved_h!r} exceeds {MAX_FIGURE_ASPECT_RATIO:g}x width ({resolved_w:g})")
        self.card_width = cw
        self.width = round(resolved_w, 2)
        self.height = round(resolved_h, 2)
        self.aria_label = aria_label
        self._parts: list[str] = []

    def add(self, svg_fragment: str) -> None:
        self._parts.append(svg_fragment)

    def panel_label(self, letter: str, x: float, y: float) -> None:
        if len(letter) != 1 or not ("a" <= letter <= "z"):
            raise ValueError(f"Panel label must be one lowercase letter a-z, got {letter!r}")
        self._parts.append(
            f'<text class="panel-label" x="{_fmt(x)}" y="{_fmt(y)}">{escape(letter)}</text>'
        )

    def text(
        self,
        content: str,
        x: float,
        y: float,
        size_px: float = TEXT_PX,
        anchor: str = "start",
        bold: bool = False,
        rotate: float = 0.0,
    ) -> None:
        size = float(size_px)
        if not math.isfinite(size) or not (MIN_TEXT_PX <= size <= MAX_TEXT_PX):
            raise ValueError(f"Figure text size must be between {MIN_TEXT_PX:g} and {MAX_TEXT_PX:g} px, got {size_px!r}")
        attrs = [f'font-size="{_fmt(size)}"', f'text-anchor="{escape(anchor, quote=True)}"']
        if bold:
            attrs.append('font-weight="700"')
        if rotate:
            attrs.append(f'transform="translate({_fmt(x)} {_fmt(y)}) rotate({_fmt(rotate)})"')
        else:
            attrs.append(f'x="{_fmt(x)}" y="{_fmt(y)}"')
        self._parts.append(f'<text {" ".join(attrs)}>{escape(str(content))}</text>')

    def bar(
        self,
        x: float,
        y: float,
        width: float,
        height: float,
        fill: str = PALETTE["blue"],
        tip: str | None = None,
        fill_opacity: float | None = None,
        stroke: str | None = None,
        stroke_width: float = 1.0,
    ) -> None:
        if width < 0 or height < 0:
            raise ValueError("bar width and height must be non-negative")
        attrs = [
            f'x="{_fmt(x)}"',
            f'y="{_fmt(y)}"',
            f'width="{_fmt(width)}"',
            f'height="{_fmt(height)}"',
            f'fill="{check_colour(fill)}"',
        ]
        if fill_opacity is not None:
            attrs.append(f'fill-opacity="{_check_opacity(fill_opacity, "fill_opacity")}"')
        if stroke is not None:
            attrs.append(f'stroke="{check_colour(stroke)}"')
            attrs.append(f'stroke-width="{_fmt(stroke_width)}"')
        self._parts.append(f'<rect {" ".join(attrs)}{_tip_attr(tip)}/>')

    def point(
        self,
        cx: float,
        cy: float,
        r: float = 3.5,
        fill: str = PALETTE["blue"],
        tip: str | None = None,
        fill_opacity: float | None = None,
        stroke: str | None = None,
        stroke_width: float = 1.0,
    ) -> None:
        if r <= 0:
            raise ValueError(f"point radius must be positive, got {r!r}")
        attrs = [f'cx="{_fmt(cx)}"', f'cy="{_fmt(cy)}"', f'r="{_fmt(r)}"', f'fill="{check_colour(fill)}"']
        if fill_opacity is not None:
            attrs.append(f'fill-opacity="{_check_opacity(fill_opacity, "fill_opacity")}"')
        if stroke is not None:
            attrs.append(f'stroke="{check_colour(stroke)}"')
            attrs.append(f'stroke-width="{_fmt(stroke_width)}"')
        self._parts.append(f'<circle {" ".join(attrs)}{_tip_attr(tip)}/>')

    def line(
        self,
        points: Sequence[tuple[float, float]],
        stroke: str = PALETTE["blue"],
        stroke_width: float = 1.8,
        dash: str | None = None,
        opacity: float | None = None,
        tip: str | None = None,
    ) -> None:
        if len(points) < 2:
            raise ValueError("line requires at least two (x, y) points")
        coords = " ".join(f"{_fmt(px)},{_fmt(py)}" for px, py in points)
        attrs = [f'points="{coords}"', 'fill="none"', f'stroke="{check_colour(stroke)}"', f'stroke-width="{_fmt(stroke_width)}"']
        if dash is not None:
            attrs.append(f'stroke-dasharray="{escape(str(dash), quote=True)}"')
        if opacity is not None:
            attrs.append(f'opacity="{_check_opacity(opacity, "opacity")}"')
        self._parts.append(f'<polyline {" ".join(attrs)}{_tip_attr(tip)}/>')

    def error_bar(
        self,
        x: float,
        y_low: float,
        y_high: float,
        cap_width: float = 6.0,
        stroke: str = TEXT_COLOUR,
        stroke_width: float = 1.0,
        opacity: float | None = None,
        tip: str | None = None,
    ) -> None:
        if not math.isfinite(cap_width) or cap_width < 0:
            raise ValueError(f"cap_width must be finite and non-negative, got {cap_width!r}")
        half = cap_width / 2.0
        attrs = [f'stroke="{check_colour(stroke)}"', f'stroke-width="{_fmt(stroke_width)}"', 'fill="none"']
        if opacity is not None:
            attrs.append(f'opacity="{_check_opacity(opacity, "opacity")}"')
        lines = [f'<line x1="{_fmt(x)}" y1="{_fmt(y_low)}" x2="{_fmt(x)}" y2="{_fmt(y_high)}"/>']
        if half > 0:
            lines.append(f'<line x1="{_fmt(x - half)}" y1="{_fmt(y_low)}" x2="{_fmt(x + half)}" y2="{_fmt(y_low)}"/>')
            lines.append(f'<line x1="{_fmt(x - half)}" y1="{_fmt(y_high)}" x2="{_fmt(x + half)}" y2="{_fmt(y_high)}"/>')
        self._parts.append(f'<g {" ".join(attrs)}{_tip_attr(tip)}>{"".join(lines)}</g>')

    def axes(
        self,
        left: float,
        top: float,
        right: float,
        bottom: float,
        x_ticks: Sequence[tuple[float, str]] = (),
        y_ticks: Sequence[tuple[float, str]] = (),
        x_label: str = "",
        y_label: str = "",
        tick_length: float = 4.0,
        x_label_offset: float = 32.0,
        y_label_offset: float = 42.0,
    ) -> None:
        if right <= left or bottom <= top:
            raise ValueError("axes requires right > left and bottom > top (SVG y grows downward)")
        parts = [f'<path class="axis" d="M {_fmt(left)} {_fmt(top)} V {_fmt(bottom)} H {_fmt(right)}"/>']
        for pos, label in x_ticks:
            parts.append(
                f'<line class="tick" x1="{_fmt(pos)}" y1="{_fmt(bottom)}" x2="{_fmt(pos)}" y2="{_fmt(bottom + tick_length)}"/>'
            )
            parts.append(
                f'<text class="tick-label" x="{_fmt(pos)}" y="{_fmt(bottom + tick_length + 12.0)}" text-anchor="middle">{escape(str(label))}</text>'
            )
        for pos, label in y_ticks:
            parts.append(
                f'<line class="tick" x1="{_fmt(left - tick_length)}" y1="{_fmt(pos)}" x2="{_fmt(left)}" y2="{_fmt(pos)}"/>'
            )
            parts.append(
                f'<text class="tick-label" x="{_fmt(left - tick_length - 4.0)}" y="{_fmt(pos + 4.0)}" text-anchor="end">{escape(str(label))}</text>'
            )
        if x_label:
            parts.append(
                f'<text class="axis-label" x="{_fmt((left + right) / 2.0)}" y="{_fmt(bottom + x_label_offset)}" text-anchor="middle">{escape(x_label)}</text>'
            )
        if y_label:
            parts.append(
                f'<text class="axis-label" transform="translate({_fmt(left - y_label_offset)} {_fmt((top + bottom) / 2.0)}) rotate(-90)" text-anchor="middle">{escape(y_label)}</text>'
            )
        self._parts.append("\\n".join(parts))

    def legend(
        self,
        items: Iterable[tuple[str, str]],
        x: float,
        y: float,
        style: str = "swatch",
        horizontal: bool = False,
        gap: float = 18.0,
    ) -> None:
        if style not in ("swatch", "line", "dot"):
            raise ValueError(f"legend style must be 'swatch', 'line', or 'dot', got {style!r}")
        parts: list[str] = []
        cursor_x = float(x)
        cursor_y = float(y)
        for label, item_colour in items:
            hex_colour = check_colour(item_colour)
            if style == "swatch":
                parts.append(
                    f'<rect x="{_fmt(cursor_x)}" y="{_fmt(cursor_y - 8.5)}" width="9" height="9" fill="{hex_colour}"/>'
                )
                text_x = cursor_x + 13.0
            elif style == "line":
                parts.append(
                    f'<line x1="{_fmt(cursor_x)}" y1="{_fmt(cursor_y - 4.0)}" x2="{_fmt(cursor_x + 16.0)}" y2="{_fmt(cursor_y - 4.0)}" stroke="{hex_colour}" stroke-width="2"/>'
                )
                text_x = cursor_x + 20.0
            else:
                parts.append(
                    f'<circle cx="{_fmt(cursor_x + 4.0)}" cy="{_fmt(cursor_y - 4.0)}" r="3.5" fill="{hex_colour}"/>'
                )
                text_x = cursor_x + 12.0
            parts.append(f'<text x="{_fmt(text_x)}" y="{_fmt(cursor_y)}" font-size="{_fmt(TEXT_PX)}">{escape(str(label))}</text>')
            if horizontal:
                cursor_x = text_x + max(30.0, len(str(label)) * 6.8) + gap
            else:
                cursor_y += gap
        self._parts.append("\\n".join(parts))

    def scale_bar(self, x: float, y: float, length: float, label: str, backdrop: bool = False) -> None:
        if not math.isfinite(length) or length <= 0:
            raise ValueError(f"length must be finite and positive, got {length!r}")
        parts: list[str] = []
        if backdrop:
            pad = 5.0
            parts.append(
                f'<rect x="{_fmt(x - pad)}" y="{_fmt(y - 19.0)}" width="{_fmt(length + 2 * pad)}" height="25" fill="{BACKGROUND}"/>'
            )
        parts.append(
            f'<line x1="{_fmt(x)}" y1="{_fmt(y)}" x2="{_fmt(x + length)}" y2="{_fmt(y)}" stroke="{TEXT_COLOUR}" stroke-width="2" stroke-linecap="butt"/>'
        )
        parts.append(
            f'<text x="{_fmt(x + length / 2.0)}" y="{_fmt(y - 5.0)}" text-anchor="middle" font-size="{_fmt(TEXT_PX)}">{escape(str(label))}</text>'
        )
        self._parts.append("\\n".join(parts))

    def to_svg(self) -> str:
        aria = f' aria-label="{escape(self.aria_label, quote=True)}"' if self.aria_label else ""
        body = "\\n".join(self._parts)
        return (
            f'<svg xmlns="http://www.w3.org/2000/svg" data-figure-style="{STYLE_ID}" '
            f'viewBox="0 0 {_fmt(self.width)} {_fmt(self.height)}" role="img"{aria}>\\n'
            f"<style>{SVG_STYLE}</style>\\n"
            f'<rect class="figure-background" x="0" y="0" width="{_fmt(self.width)}" height="{_fmt(self.height)}" fill="{BACKGROUND}"/>\\n'
            f"{body}\\n"
            "</svg>"
        )


def _local_tag(element: ET.Element) -> str:
    tag = element.tag
    return tag.rsplit("}", 1)[-1].lower() if "}" in tag else tag.lower()


def _get_attr(element: ET.Element, name_lower: str) -> str | None:
    for key, value in element.attrib.items():
        local = key.rsplit("}", 1)[-1].lower() if "}" in key else key.lower()
        if local == name_lower:
            return value
    return None


def _normalise_colour(raw: str) -> tuple[str, float] | None:
    value = raw.strip().lower()
    if value == "black":
        return "#000000", 1.0
    if value == "white":
        return "#ffffff", 1.0
    short = _SHORT_HEX_RE.match(value)
    if short:
        r, g, b = short.groups()
        return f"#{r}{r}{g}{g}{b}{b}", 1.0
    if _FULL_HEX_RE.match(value):
        return value, 1.0
    rgb = _RGB_RE.match(value)
    if rgb:
        r, g, b = int(rgb.group(1)), int(rgb.group(2)), int(rgb.group(3))
        alpha = 1.0 if rgb.group(4) is None else float(rgb.group(4))
        if r <= 255 and g <= 255 and b <= 255 and 0.0 <= alpha <= 1.0:
            return f"#{r:02x}{g:02x}{b:02x}", alpha
    return None


def _parse_decls(raw: str) -> dict[str, str]:
    stripped = re.sub(r"/\\*[\\s\\S]*?\\*/", "", raw)
    out: dict[str, str] = {}
    for part in stripped.split(";"):
        if ":" not in part:
            continue
        prop, val = part.split(":", 1)
        prop = prop.strip().lower()
        val = val.strip()
        if prop and val:
            out[prop] = val
    return out


def _allowed_font_family(raw: str) -> bool:
    families = [p.strip().strip("\\"'").strip().lower() for p in raw.split(",") if p.strip()]
    return bool(families) and families[0] in ("arial", "helvetica") and all(f in _ALLOWED_FONT_FAMILIES for f in families)


def _parse_font_size(raw: str) -> float | None:
    match = _FONT_SIZE_RE.match(raw.strip())
    return float(match.group(1)) if match else None


def _is_bold(weight: str) -> bool:
    w = weight.strip().lower()
    if w in ("bold", "bolder"):
        return True
    try:
        return float(w) >= 700
    except ValueError:
        return False


def _parse_selector(raw: str) -> tuple[list[tuple[str | None, list[str], list[str], list[tuple[str, str | None]]]], list[str]]:
    text = raw.strip()
    if not text:
        raise ValueError(f"CSS uses unsupported selector {raw!r}")
    parts: list[tuple[str | None, list[str], list[str], list[tuple[str, str | None]]]] = []
    combinators: list[str] = []
    i = 0
    n = len(text)

    def read_ident() -> str:
        nonlocal i
        start = i
        while i < n and (text[i].isalnum() or text[i] in "_-"):
            i += 1
        return text[start:i]

    while i < n:
        tag: str | None = None
        classes: list[str] = []
        ids: list[str] = []
        attrs: list[tuple[str, str | None]] = []

        if text[i] == "*":
            tag = "*"
            i += 1
        elif text[i].isalpha():
            tag = read_ident().lower()

        while i < n:
            ch = text[i]
            if ch == ".":
                i += 1
                if i >= n or not (text[i].isalpha() or text[i] in "_-"):
                    raise ValueError(f"CSS uses unsupported selector {raw!r}")
                classes.append(read_ident())
            elif ch == "#":
                i += 1
                if i >= n or not (text[i].isalpha() or text[i] in "_-"):
                    raise ValueError(f"CSS uses unsupported selector {raw!r}")
                ids.append(read_ident())
            elif ch == "[":
                i += 1
                while i < n and text[i].isspace():
                    i += 1
                name_start = i
                while i < n and (text[i].isalnum() or text[i] in "_.:-"):
                    i += 1
                attr_name = text[name_start:i].lower()
                if not attr_name:
                    raise ValueError(f"CSS uses unsupported selector {raw!r}")
                while i < n and text[i].isspace():
                    i += 1
                attr_val: str | None = None
                if i < n and text[i] == "]":
                    i += 1
                elif i < n and text[i] == "=":
                    i += 1
                    while i < n and text[i].isspace():
                        i += 1
                    if i >= n:
                        raise ValueError(f"CSS uses unsupported selector {raw!r}")
                    if text[i] in ('"', "'"):
                        quote = text[i]
                        i += 1
                        chars: list[str] = []
                        while i < n and text[i] != quote:
                            if text[i] == "\\\\" and i + 1 < n:
                                i += 1
                            chars.append(text[i])
                            i += 1
                        if i >= n or text[i] != quote:
                            raise ValueError(f"CSS uses unsupported selector {raw!r}")
                        i += 1
                        attr_val = "".join(chars)
                    else:
                        val_start = i
                        while i < n and not text[i].isspace() and text[i] not in "]\\"'=<>\\x60":
                            i += 1
                        attr_val = text[val_start:i]
                        if not attr_val:
                            raise ValueError(f"CSS uses unsupported selector {raw!r}")
                    while i < n and text[i].isspace():
                        i += 1
                    if i >= n or text[i] != "]":
                        raise ValueError(f"CSS uses unsupported selector {raw!r}")
                    i += 1
                else:
                    raise ValueError(f"CSS uses unsupported selector {raw!r}")
                attrs.append((attr_name, attr_val))
            elif ch.isspace() or ch in ">+~":
                break
            else:
                raise ValueError(f"CSS uses unsupported selector {raw!r}")

        if tag is None and not classes and not ids and not attrs:
            raise ValueError(f"CSS uses unsupported selector {raw!r}")
        parts.append((tag, classes, ids, attrs))

        if i >= n:
            break
        while i < n and text[i].isspace():
            i += 1
        if i >= n:
            break
        if text[i] in ">+~":
            combinators.append(text[i])
            i += 1
            while i < n and text[i].isspace():
                i += 1
            if i >= n:
                raise ValueError(f"CSS uses unsupported selector {raw!r}")
        else:
            combinators.append(" ")
    return parts, combinators


def _compound_matches(compound: tuple[str | None, list[str], list[str], list[tuple[str, str | None]]], element: ET.Element) -> bool:
    tag, classes, ids, attrs = compound
    if tag is not None and tag != "*" and _local_tag(element) != tag:
        return False
    if classes:
        el_classes = set((_get_attr(element, "class") or "").split())
        if any(cls not in el_classes for cls in classes):
            return False
    if ids:
        el_id = (_get_attr(element, "id") or "").strip()
        if any(el_id != expected for expected in ids):
            return False
    for attr_name, attr_val in attrs:
        actual = _get_attr(element, attr_name)
        if actual is None:
            return False
        if attr_val is not None and actual != attr_val:
            return False
    return True


def _selector_matches(
    parsed: tuple[list[tuple[str | None, list[str], list[str], list[tuple[str, str | None]]]], list[str]],
    element: ET.Element,
    ancestors: list[ET.Element],
) -> bool:
    parts, combinators = parsed

    def _match_at(part_idx: int, current: ET.Element, cur_ancestors: list[ET.Element]) -> bool:
        if not _compound_matches(parts[part_idx], current):
            return False
        if part_idx == 0:
            return True
        comb = combinators[part_idx - 1]
        if comb == ">":
            return bool(cur_ancestors) and _match_at(part_idx - 1, cur_ancestors[-1], cur_ancestors[:-1])
        if comb == " ":
            return any(_match_at(part_idx - 1, cur_ancestors[k], cur_ancestors[:k]) for k in range(len(cur_ancestors) - 1, -1, -1))
        if not cur_ancestors:
            return False
        siblings = list(cur_ancestors[-1])
        pos = siblings.index(current) if current in siblings else -1
        if pos <= 0:
            return False
        if comb == "+":
            return _match_at(part_idx - 1, siblings[pos - 1], cur_ancestors)
        return any(_match_at(part_idx - 1, siblings[s], cur_ancestors) for s in range(pos - 1, -1, -1))

    return _match_at(len(parts) - 1, element, ancestors)


def _check_colour_prop(prop: str, raw: str, *, is_text: bool, is_root: bool) -> None:
    lowered = raw.strip().lower()
    if lowered in ("none", "transparent", "currentcolor"):
        if is_text and prop == "fill" and lowered != "currentcolor":
            raise ValueError(f"invisible text ({prop}: {raw})")
        return
    if re.match(r"^url\\(\\s*#[^)]+\\)$", lowered):
        if is_text and prop in ("fill", "color"):
            raise ValueError(f"painted text ({prop}: {raw}) is not allowed")
        return
    parsed = _normalise_colour(lowered)
    if parsed is None:
        raise ValueError(f"colour {raw!r} on {prop} is not in the Wong (2011) palette")
    hex_colour, alpha = parsed
    if prop in ("background", "background-color") and is_root:
        if hex_colour != BACKGROUND or alpha < 1.0:
            raise ValueError(f"background {raw!r} must be light ({BACKGROUND})")
        return
    if prop == "color" or (is_text and prop == "fill"):
        if hex_colour != TEXT_COLOUR or alpha < _MIN_TEXT_OPACITY:
            raise ValueError(f"text must be black ({TEXT_COLOUR}) with contrast > 4.5:1, got {prop}: {raw}")
        return
    if is_text and prop == "stroke":
        raise ValueError(f"text must not have a stroke ({raw})")
    if hex_colour not in _ALLOWED_COLOURS:
        raise ValueError(f"colour {raw!r} on {prop} is not in the Wong (2011) palette")


def _check_css_decl(prop: str, val: str, *, is_text: bool, is_root: bool, is_panel: bool) -> None:
    trimmed = val.strip()
    lowered = trimmed.lower()
    if _IMPORTANT_RE.search(trimmed):
        raise ValueError(f"CSS uses !important on {prop}")
    if prop in ("font", "all"):
        raise ValueError(f"CSS uses disallowed {prop!r} shorthand")
    if prop == "animation" or prop.startswith("animation-"):
        if lowered != "none":
            raise ValueError(f"CSS uses disallowed {prop}: {trimmed}")
        return
    if prop in ("filter", "box-shadow", "text-shadow"):
        if lowered != "none":
            raise ValueError(f"CSS uses disallowed {prop}: {trimmed}")
        return
    if prop == "font-family":
        if not _allowed_font_family(trimmed):
            raise ValueError(f"disallowed font-family {trimmed!r} (use Arial or Helvetica sans-serif)")
        return
    if prop == "font-size":
        size = _parse_font_size(trimmed)
        if size is None:
            raise ValueError(f"unsupported font-size {trimmed!r}")
        if is_panel:
            if abs(size - PANEL_LABEL_PX) > 0.01:
                raise ValueError(f"panel-label font-size must be {PANEL_LABEL_PX:g} px, got {size}")
        elif not (MIN_TEXT_PX <= size <= MAX_TEXT_PX):
            raise ValueError(f"font-size {size} px is outside {MIN_TEXT_PX:g} to {MAX_TEXT_PX:g} px")
        return
    if prop == "font-style" and is_panel and lowered != "normal":
        raise ValueError(f"panel label must be upright, got font-style: {trimmed}")
    if prop == "font-weight" and is_panel and not _is_bold(lowered):
        raise ValueError(f"panel label must be bold, got font-weight: {trimmed}")
    if prop in ("fill", "stroke", "stop-color", "color", "background", "background-color"):
        _check_colour_prop(prop, trimmed, is_text=is_text, is_root=is_root)


def check_svg(svg: str, card_width: int = 1) -> None:
    """Validates a computed card's SVG against the shared Nature figure rules for card_width (1–4, default 1)."""
    if not re.match(r"^\\s*(?:<\\?xml[^>]*\\?>\\s*)?(?:<!--[\\s\\S]*?-->\\s*)*<svg(?:\\s|>)", svg, re.I):
        raise ValueError("Computed figure root element must be an unprefixed <svg>")
    try:
        root = ET.fromstring(svg)
    except ET.ParseError as exc:
        raise ValueError(f"Computed figure is not valid SVG XML: {exc}") from exc
    if _local_tag(root) != "svg":
        raise ValueError("Computed figure root element must be <svg>")
    if (_get_attr(root, "data-figure-style") or "").strip() != STYLE_ID:
        raise ValueError(f'Computed figure missing data-figure-style="{STYLE_ID}"')

    raw_vb = _get_attr(root, "viewbox") or ""
    vb_parts = [p for p in re.split(r"[\\s,]+", raw_vb.strip()) if p]
    if len(vb_parts) != 4:
        raise ValueError("Computed figure needs a 4-number viewBox")
    try:
        vx, vy, vw, vh = (float(p) for p in vb_parts)
    except ValueError as exc:
        raise ValueError("Computed figure viewBox must hold 4 finite numbers") from exc
    if not all(math.isfinite(v) for v in (vx, vy, vw, vh)) or vw <= 0 or vh <= 0:
        raise ValueError("Computed figure viewBox width and height must be finite and positive")
    cw = _validate_card_width(card_width)
    nominal_w = CARD_FIGURE_WIDTHS[cw]
    min_w = nominal_w * (1.0 - FIGURE_WIDTH_TOLERANCE_RATIO)
    max_w = nominal_w * (1.0 + FIGURE_WIDTH_TOLERANCE_RATIO)
    if vw < min_w - _DIMENSION_TOLERANCE or vw > max_w + _DIMENSION_TOLERANCE:
        raise ValueError(
            f"Figure width {vw} is outside {min_w:g}–{max_w:g} for a width-{cw} card (standard {nominal_w:g})"
        )
    if vh < MIN_FIGURE_HEIGHT - _DIMENSION_TOLERANCE or vh > MAX_FIGURE_HEIGHT + _DIMENSION_TOLERANCE:
        raise ValueError(f"Figure height {vh} is outside {MIN_FIGURE_HEIGHT:g}–{MAX_FIGURE_HEIGHT:g}")
    if vh > vw * MAX_FIGURE_ASPECT_RATIO + _DIMENSION_TOLERANCE:
        raise ValueError(f"Figure height {vh} exceeds {MAX_FIGURE_ASPECT_RATIO:g}x its width ({vw})")

    styles = [el for el in root.iter() if _local_tag(el) == "style"]
    if not styles or "".join(styles[0].itertext()).strip() != SVG_STYLE.strip():
        raise ValueError("Computed figure must include figure_style.SVG_STYLE as its first <style> element")
    first_media = (_get_attr(styles[0], "media") or "").strip().lower()
    if first_media not in ("", "all", "screen"):
        raise ValueError(f"Shared figure stylesheet may not be disabled with media={first_media!r}")

    added_rules: list[tuple[list[tuple[list[tuple[str | None, list[str], list[str], list[tuple[str, str | None]]]], list[str]]], dict[str, str]]] = []
    for extra_style in styles[1:]:
        css = re.sub(r"/\\*[\\s\\S]*?\\*/", "", "".join(extra_style.itertext()))
        if re.search(r"@import\\b|@font-face\\b", css, re.I):
            raise ValueError("Computed figure stylesheet may not use @import or @font-face")
        if re.search(r"@keyframes\\b", css, re.I):
            raise ValueError("Computed figure stylesheet may not use @keyframes")
        if _IMPORTANT_RE.search(css):
            raise ValueError("Computed figure stylesheet may not use !important")
        for match in re.finditer(r"([^{}@]+)\\{([^{}]*)\\}", css):
            raw_selectors = [s.strip() for s in match.group(1).split(",") if s.strip()]
            parsed_selectors = [_parse_selector(s) for s in raw_selectors]
            decls = _parse_decls(match.group(2))
            lowered = [s.lower() for s in raw_selectors]
            is_panel = bool(lowered) and all(".panel-label" in s for s in lowered)
            is_text = any(
                re.search(r"(?:^|[\\s>+~])(?:text|tspan)(?:$|[.#:\\s>+~\\[])", s)
                or re.search(r"\\.(?:panel-label|tick-label|axis-label)(?:$|[.#:\\s>+~\\[])", s)
                for s in lowered
            )
            is_root_sel = any(re.search(r"(?:^|[\\s>+~])svg(?:$|[.#:\\s>+~\\[])", s) for s in lowered)
            for prop, val in decls.items():
                _check_css_decl(prop, val, is_text=is_text, is_root=is_root_sel, is_panel=is_panel)
            added_rules.append((parsed_selectors, decls))

    def _matched_decls(el: ET.Element, ancestors: list[ET.Element]) -> dict[str, str]:
        combined: dict[str, str] = {}
        for selectors, decls in added_rules:
            if any(_selector_matches(s, el, ancestors) for s in selectors):
                combined.update(decls)
        combined.update(_parse_decls(_get_attr(el, "style") or ""))
        return combined

    # Check visible, un-transformed #ffffff background rect covering the viewBox (without CSS geometry overrides).
    bg_found = False
    for child in list(root):
        tag = _local_tag(child)
        if tag in ("style", "defs", "title", "desc"):
            continue
        if tag != "rect":
            break
        css = _matched_decls(child, [root])
        fill = (css.get("fill") or _get_attr(child, "fill") or "").strip().lower()
        parsed_bg = _normalise_colour(fill)
        if parsed_bg is None or parsed_bg[0] != BACKGROUND or parsed_bg[1] < 1.0:
            break
        for geom_prop in ("width", "height", "x", "y"):
            if geom_prop in css:
                raise ValueError(f"Background rect cannot override {geom_prop} via CSS")
        for op_prop in ("opacity", "fill-opacity"):
            raw_op = css.get(op_prop) or _get_attr(child, op_prop)
            if raw_op is not None and float(raw_op) < 1.0:
                raise ValueError(f"Background rect cannot have {op_prop} < 1")
        if (css.get("display") or _get_attr(child, "display") or "").strip().lower() == "none":
            raise ValueError("Background rect cannot be display: none")
        if (css.get("visibility") or _get_attr(child, "visibility") or "").strip().lower() in ("hidden", "collapse"):
            raise ValueError("Background rect cannot be hidden")
        tf = (css.get("transform") or _get_attr(child, "transform") or "").strip().lower()
        if tf and tf != "none":
            raise ValueError("Background rect cannot have a transform")
        rx = 0.0 if _get_attr(child, "x") is None else float(_get_attr(child, "x") or "0")
        ry = 0.0 if _get_attr(child, "y") is None else float(_get_attr(child, "y") or "0")
        rw_raw = _get_attr(child, "width") or ""
        rh_raw = _get_attr(child, "height") or ""
        rw = vw if rw_raw.strip() == "100%" else float(rw_raw)
        rh = vh if rh_raw.strip() == "100%" else float(rh_raw)
        if (
            rx <= vx + _DIMENSION_TOLERANCE
            and ry <= vy + _DIMENSION_TOLERANCE
            and rx + rw >= vx + vw - _DIMENSION_TOLERANCE
            and ry + rh >= vy + vh - _DIMENSION_TOLERANCE
        ):
            bg_found = True
        break
    if not bg_found:
        raise ValueError(f"Computed figure needs a visible, un-transformed {BACKGROUND} background <rect> covering its viewBox")

    def _walk(
        el: ET.Element,
        ancestors: list[ET.Element],
        *,
        is_root: bool,
        font_size: float,
        font_weight: str,
        font_style: str,
        opacity: float,
        fill_opacity: float,
        fill_alpha: float,
        has_scale: bool,
        in_panel: bool,
        in_text: bool,
    ) -> None:
        tag = _local_tag(el)
        if tag in _FORBIDDEN_TAGS or _FILTER_PRIMITIVE_RE.match(tag):
            raise ValueError(f"Computed figure uses disallowed <{tag}>")
        if not is_root and tag == "svg" and _get_attr(el, "viewbox") is not None:
            raise ValueError("Computed figure may not contain a nested <svg> with a viewBox")
        if tag == "symbol" and _get_attr(el, "viewbox") is not None:
            raise ValueError("Computed figure may not contain a <symbol> with a viewBox")
        filt = _get_attr(el, "filter")
        if filt is not None and filt.strip().lower() != "none":
            raise ValueError(f"Computed figure uses disallowed filter {filt!r}")

        classes = set((_get_attr(el, "class") or "").split())
        is_text_el = tag in ("text", "tspan")
        is_panel = in_panel or ("panel-label" in classes)
        css = _matched_decls(el, ancestors)
        for prop, val in css.items():
            _check_css_decl(prop, val, is_text=is_text_el or in_text, is_root=is_root, is_panel=is_panel)

        if is_root:
            if (css.get("display") or _get_attr(el, "display") or "").strip().lower() == "none":
                raise ValueError("Computed figure <svg> cannot be display: none")
            if (css.get("visibility") or _get_attr(el, "visibility") or "").strip().lower() in ("hidden", "collapse"):
                raise ValueError("Computed figure <svg> cannot be hidden")

        ff = _get_attr(el, "font-family")
        if ff is not None and not _allowed_font_family(ff):
            raise ValueError(f"Computed figure uses disallowed font-family {ff!r}")
        for colour_attr in ("fill", "stroke", "stop-color", "color"):
            val = _get_attr(el, colour_attr)
            if val is not None:
                _check_colour_prop(colour_attr, val, is_text=is_text_el or in_text, is_root=is_root)

        if tag in ("lineargradient", "radialgradient"):
            non_white: set[str] = set()
            grad_ancestors = [*ancestors, el]
            for stop in list(el):
                if _local_tag(stop) != "stop":
                    continue
                stop_css = _matched_decls(stop, grad_ancestors)
                sc = stop_css.get("stop-color") or _get_attr(stop, "stop-color")
                if sc is None:
                    continue
                norm = _normalise_colour(sc)
                if norm is None or norm[0] not in _ALLOWED_COLOURS:
                    raise ValueError(f"Gradient stop colour {sc!r} is not in the Wong (2011) palette")
                if norm[0] != BACKGROUND:
                    non_white.add(norm[0])
            if len(non_white) > 1:
                raise ValueError(f"Gradient uses more than one Wong colour ({sorted(non_white)}); use at most one hue plus {BACKGROUND}")

        raw_op = css.get("opacity") or _get_attr(el, "opacity")
        eff_op = opacity
        if raw_op is not None:
            parsed_op = float(raw_op)
            if not (0.0 <= parsed_op <= 1.0):
                raise ValueError(f"opacity must be between 0 and 1, got {raw_op!r}")
            eff_op *= parsed_op
        raw_fop = css.get("fill-opacity") or _get_attr(el, "fill-opacity")
        eff_fop = fill_opacity
        if raw_fop is not None:
            parsed_fop = float(raw_fop)
            if not (0.0 <= parsed_fop <= 1.0):
                raise ValueError(f"fill-opacity must be between 0 and 1, got {raw_fop!r}")
            eff_fop = parsed_fop

        tf = css.get("transform") or _get_attr(el, "transform") or ""
        next_scale = has_scale or bool(_SCALE_TRANSFORM_RE.search(tf))
        if tag == "use" and next_scale:
            raise ValueError("<use> may not be scaled with a scale or matrix transform")

        default_size = font_size
        default_weight = font_weight
        default_style = font_style
        if "panel-label" in classes:
            default_size = PANEL_LABEL_PX
            default_weight = "700"
            default_style = "normal"
        elif "tick-label" in classes:
            default_size = TICK_LABEL_PX
        elif "axis-label" in classes:
            default_size = AXIS_LABEL_PX

        raw_fs = css.get("font-size") or _get_attr(el, "font-size")
        eff_size = default_size
        if raw_fs is not None:
            parsed_fs = _parse_font_size(raw_fs)
            if parsed_fs is None:
                raise ValueError(f"Unsupported font-size {raw_fs!r}")
            eff_size = parsed_fs
            if not is_panel and not (MIN_TEXT_PX <= eff_size <= MAX_TEXT_PX):
                raise ValueError(f"font-size {eff_size} px is outside {MIN_TEXT_PX:g} to {MAX_TEXT_PX:g} px")

        eff_weight = (css.get("font-weight") or _get_attr(el, "font-weight") or default_weight).strip().lower()
        eff_style = (css.get("font-style") or _get_attr(el, "font-style") or default_style).strip().lower()

        eff_fill_alpha = fill_alpha
        if is_text_el:
            if next_scale:
                raise ValueError("Text may not be scaled with a scale or matrix transform")
            raw_fill = css.get("fill") or _get_attr(el, "fill")
            if raw_fill is not None:
                parsed_fill = _normalise_colour(raw_fill)
                eff_fill_alpha = parsed_fill[1] if parsed_fill is not None else 1.0
            total_op = eff_op * eff_fop * eff_fill_alpha
            if total_op < _MIN_TEXT_OPACITY:
                raise ValueError(f"Text contrast too low (effective opacity {total_op:.2f})")
            if is_panel:
                if abs(eff_size - PANEL_LABEL_PX) > 0.01:
                    raise ValueError(f"Panel label must be {PANEL_LABEL_PX:g} px, got {eff_size}")
                if not _is_bold(eff_weight):
                    raise ValueError("Panel label must be bold")
                if eff_style != "normal":
                    raise ValueError(f"Panel label must be upright, got {eff_style!r}")
                if tag == "text":
                    label_text = "".join(el.itertext()).strip()
                    if not _PANEL_LABEL_RE.match(label_text):
                        raise ValueError(f"Panel label must be one lowercase letter a-z, got {label_text!r}")
            elif not (MIN_TEXT_PX <= eff_size <= MAX_TEXT_PX):
                raise ValueError(f"Text font-size {eff_size} px is outside {MIN_TEXT_PX:g} to {MAX_TEXT_PX:g} px")

        next_ancestors = [*ancestors, el]
        for child in list(el):
            if _local_tag(child) == "style":
                continue
            _walk(
                child,
                next_ancestors,
                is_root=False,
                font_size=eff_size,
                font_weight=eff_weight,
                font_style=eff_style,
                opacity=eff_op,
                fill_opacity=eff_fop,
                fill_alpha=eff_fill_alpha,
                has_scale=next_scale,
                in_panel=is_panel,
                in_text=is_text_el or in_text,
            )

    _walk(
        root,
        [],
        is_root=True,
        font_size=TEXT_PX,
        font_weight="normal",
        font_style="normal",
        opacity=1.0,
        fill_opacity=1.0,
        fill_alpha=1.0,
        has_scale=False,
        in_panel=False,
        in_text=False,
    )


def write_card_html(
    html_path: str | Path,
    title: str,
    summary: str,
    figure: Figure | str,
    card_width: int | None = None,
) -> str:
    """Validates the figure against the Nature style and card-width rules and writes a self-contained computed card HTML file atomically."""
    if card_width is None:
        resolved_card_width = figure.card_width if isinstance(figure, Figure) else 1
    else:
        resolved_card_width = _validate_card_width(card_width)
    svg = figure.to_svg() if isinstance(figure, Figure) else figure
    check_svg(svg, card_width=resolved_card_width)
    document = (
        "<!doctype html>\\n"
        "<html>\\n"
        "<head>\\n"
        '<meta charset="utf-8">\\n'
        f'<meta name="card-width" content="{resolved_card_width}">\\n'
        f"<title>{escape(title)}</title>\\n"
        f"<style>{CARD_STYLE}</style>\\n"
        "</head>\\n"
        "<body>\\n"
        f'<div class="figure">{svg}</div>\\n'
        f"<h1>{escape(title)}</h1>\\n"
        f"<p>{escape(summary)}</p>\\n"
        "</body>\\n"
        "</html>\\n"
    )
    target = Path(html_path)
    temporary = Path(f"{target}.tmp")
    temporary.write_text(document, encoding="utf-8")
    os.replace(temporary, target)
    return str(target)


def render_preview(figure: Figure | str, png_path: str | Path, scale: float = 2.0) -> str:
    """Renders an SVG figure to PNG with rsvg-convert so a run can inspect it for clipping or overlap."""
    rsvg = shutil.which("rsvg-convert")
    if rsvg is None:
        for candidate in ("/opt/homebrew/bin/rsvg-convert", "/usr/local/bin/rsvg-convert", "/usr/bin/rsvg-convert"):
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                rsvg = candidate
                break
    if rsvg is None:
        raise RuntimeError("rsvg-convert was not found; install librsvg to render SVG previews.")
    svg = figure.to_svg() if isinstance(figure, Figure) else figure
    target = Path(png_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    result = subprocess.run(
        [rsvg, "-z", str(scale), "-o", str(target)],
        input=svg.encode("utf-8"),
        capture_output=True,
    )
    if result.returncode != 0:
        detail = result.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"rsvg-convert failed (exit {result.returncode}): {detail}")
    return str(target)
`;
}
