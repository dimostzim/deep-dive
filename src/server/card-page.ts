// How a card file is served to its frame: in an opaque origin that runs scripts but cannot reach
// the app or other cards, with a small script that passes the card's height, theme and drags, asks
// the window to close the enlarged card on Escape, and keeps links from navigating the frame, and, in a
// computed card, with the script of its figure.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { CARD_CLOSE_MESSAGE, CARD_DRAG_MESSAGE, CARD_ENLARGED_MESSAGE, CARD_HEIGHT_MESSAGE, CARD_THEME_MESSAGE } from "../shared/api.ts";
import { CARD_STYLE, LEGACY_CARD_STYLES, normaliseCssWhitespace } from "./figure-style.ts";
import { USER_CARD_EXTRA_STYLE } from "./user-card.ts";

const INTER_LATIN_WOFF2_PATTERN = /^inter-latin-wght-normal(?:-[A-Za-z0-9_-]+)?\.woff2$/i;
const NODE_MODULES_INTER_WOFF2 = path.join("node_modules", "@fontsource-variable", "inter", "files", "inter-latin-wght-normal.woff2");
const cardFontStyleCache = new Map<string, string>();

const LEGACY_CARD_STYLE_SET = new Set(LEGACY_CARD_STYLES.map(normaliseCssWhitespace));
const LEGACY_USER_CARD_EXTRA_STYLE = normaliseCssWhitespace(`
h1:first-child { margin-top: 0; }
h1, p { overflow-wrap: anywhere; }
p + p { margin-top: 8px; }
`);
const LEGACY_USER_CARD_STYLE_SET = new Set(
  LEGACY_CARD_STYLES.map((legacy) => `${normaliseCssWhitespace(legacy)} ${LEGACY_USER_CARD_EXTRA_STYLE}`),
);

/** Minimum scale (relative to viewBox width) for an enlarged computed figure so labels stay readable in narrow windows. */
export const MIN_ENLARGED_FIGURE_SCALE = 0.8;

// A card is self-contained: it runs its own inline scripts and styles and loads nothing, not even
// from the app's server, so its images, fonts and plotting code are inside the card file.
export const CARD_CONTENT_SECURITY_POLICY = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

// The window gives the first theme in the fragment (#theme=light) and later ones by message.
const CARD_BRIDGE_SCRIPT = `<script>(function () {
  var root = document.documentElement;
  function setTheme(theme) { if (theme === "dark" || theme === "light") root.setAttribute("data-theme", theme); }
  var fragment = /theme=(dark|light)/.exec(location.hash);
  if (fragment) setTheme(fragment[1]);
  addEventListener("message", function (event) {
    if (event.source !== parent || !event.data) return;
    if (event.data.type === ${JSON.stringify(CARD_THEME_MESSAGE)}) setTheme(event.data.theme);
    if (event.data.type === ${JSON.stringify(CARD_ENLARGED_MESSAGE)}) {
      if (event.data.enlarged) root.setAttribute("data-enlarged", "true");
      else root.removeAttribute("data-enlarged");
    }
  });
  var lastHeight;
  function reportHeight() {
    var height = Math.ceil(root.getBoundingClientRect().height);
    if (height === lastHeight) return;
    lastHeight = height;
    parent.postMessage({ type: ${JSON.stringify(CARD_HEIGHT_MESSAGE)}, height: height }, "*");
  }
  new ResizeObserver(reportHeight).observe(root);
  addEventListener("load", reportHeight);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(reportHeight);
  // Files dropped on a card are added to the board, so the card tells the window when files are dragged into it.
  addEventListener("dragenter", function (event) {
    if (event.dataTransfer && Array.prototype.indexOf.call(event.dataTransfer.types, "Files") !== -1) {
      parent.postMessage({ type: ${JSON.stringify(CARD_DRAG_MESSAGE)} }, "*");
    }
  });
  // A link would take the card's frame away from the card, so links in a card lead nowhere.
  document.addEventListener("click", function (event) {
    if (event.target instanceof Element && event.target.closest("a, area")) event.preventDefault();
  }, true);
  // Escape in the enlarged card closes it. Listening first, in the capture phase, a card's own listener cannot stop it.
  addEventListener("keydown", function (event) {
    if (event.key === "Escape") parent.postMessage({ type: ${JSON.stringify(CARD_CLOSE_MESSAGE)} }, "*");
  }, true);
})();</script>`;

function findChildElement(
  parent: DefaultTreeAdapterTypes.ParentNode,
  tagName: string,
): DefaultTreeAdapterTypes.Element | undefined {
  for (const child of parent.childNodes) {
    if ("tagName" in child && child.tagName === tagName) return child;
  }
  return undefined;
}

function collectStyleElements(
  root: DefaultTreeAdapterTypes.ParentNode,
  found: DefaultTreeAdapterTypes.Element[] = [],
): DefaultTreeAdapterTypes.Element[] {
  for (const child of root.childNodes) {
    if (!("tagName" in child)) continue;
    if (child.tagName.toLowerCase() === "style") found.push(child);
    collectStyleElements(child, found);
  }
  return found;
}

/** Replaces any recognized legacy CARD_STYLE block inside real <style> elements with the current CARD_STYLE. */
function upgradeLegacyCardStyle(cardHtml: string): string {
  const document = parse(cardHtml, { sourceCodeLocationInfo: true });
  const spans: { start: number; end: number; replacement: string }[] = [];
  for (const styleEl of collectStyleElements(document)) {
    const startTag = styleEl.sourceCodeLocation?.startTag;
    const endTag = styleEl.sourceCodeLocation?.endTag;
    if (startTag === undefined || endTag === undefined) continue;
    const normalized = normaliseCssWhitespace(cardHtml.slice(startTag.endOffset, endTag.startOffset));
    if (LEGACY_CARD_STYLE_SET.has(normalized)) {
      spans.push({ start: startTag.endOffset, end: endTag.startOffset, replacement: CARD_STYLE });
    } else if (LEGACY_USER_CARD_STYLE_SET.has(normalized)) {
      spans.push({ start: startTag.endOffset, end: endTag.startOffset, replacement: CARD_STYLE + USER_CARD_EXTRA_STYLE });
    }
  }
  if (spans.length === 0) return cardHtml;
  spans.sort((a, b) => b.start - a.start);
  let upgraded = cardHtml;
  for (const span of spans) {
    upgraded = upgraded.slice(0, span.start) + span.replacement + upgraded.slice(span.end);
  }
  return upgraded;
}

function findBridgeInsertOffset(html: string): number {
  const document = parse(html, { sourceCodeLocationInfo: true });
  const htmlEl = findChildElement(document, "html");
  const headEl = htmlEl === undefined ? undefined : findChildElement(htmlEl, "head");
  const bodyEl = htmlEl === undefined ? undefined : findChildElement(htmlEl, "body");
  const doctype = document.childNodes.find(
    (node): node is DefaultTreeAdapterTypes.DocumentType => node.nodeName === "#documentType",
  );
  return (
    headEl?.sourceCodeLocation?.startTag?.endOffset ??
    htmlEl?.sourceCodeLocation?.startTag?.endOffset ??
    bodyEl?.sourceCodeLocation?.startTag?.endOffset ??
    doctype?.sourceCodeLocation?.endOffset ??
    0
  );
}

async function findInterWoff2InAssets(assetsFolder: string): Promise<string | undefined> {
  const entries = await readdir(assetsFolder).catch(() => undefined);
  if (entries === undefined) return undefined;
  const match = entries.filter((entry) => INTER_LATIN_WOFF2_PATTERN.test(entry)).sort()[0];
  return match === undefined ? undefined : path.join(assetsFolder, match);
}

function collectCandidateRoots(rendererFolder?: string): string[] {
  const roots: string[] = [];
  if (rendererFolder !== undefined) roots.push(path.resolve(rendererFolder, "..", ".."));
  roots.push(process.cwd());
  return [...new Set(roots)];
}

/**
 * Loads the bundled Inter Variable Latin woff2 once and builds an inline `<style>` `@font-face`
 * rule so sandboxed opaque-origin card iframes render with the same bundled Inter font as the app.
 * Resolves from `<rendererFolder>/assets` first (for packaged Electron app.asar), then falls back
 * to `dist/renderer/assets` and `node_modules/@fontsource-variable/inter` for dev and tests.
 */
export async function loadCardFontStyle(rendererFolder?: string): Promise<string> {
  const candidates: string[] = [];
  if (rendererFolder !== undefined) {
    const rendererFont = await findInterWoff2InAssets(path.join(rendererFolder, "assets"));
    if (rendererFont !== undefined) candidates.push(rendererFont);
  }
  const roots = collectCandidateRoots(rendererFolder);
  for (const root of roots) {
    const distFont = await findInterWoff2InAssets(path.join(root, "dist", "renderer", "assets"));
    if (distFont !== undefined) candidates.push(distFont);
  }
  for (const root of roots) {
    candidates.push(path.join(root, NODE_MODULES_INTER_WOFF2));
  }
  for (const candidate of candidates) {
    const cached = cardFontStyleCache.get(candidate);
    if (cached !== undefined) return cached;
    const bytes = await readFile(candidate).catch(() => undefined);
    if (bytes !== undefined && bytes.length > 0) {
      const styleTag = formatCardFontStyleTag(bytes);
      cardFontStyleCache.set(candidate, styleTag);
      return styleTag;
    }
  }
  return "";
}

function formatCardFontStyleTag(woff2Bytes: Buffer): string {
  const base64 = woff2Bytes.toString("base64");
  return `<style data-deep-dive-font="inter-variable">@font-face { font-family: "Inter Variable"; font-style: normal; font-weight: 100 900; font-display: swap; src: url("data:font/woff2;base64,${base64}") format("woff2"); }</style>`;
}

/**
 * Puts the bridge script (and optional bundled font `<style>`) first in the card's real `<head>`
 * (or after `<html>`, `<body>`, or `<!doctype>` when `<head>` is absent, else prepends outside any
 * leading comment), and upgrades any recognized legacy CARD_STYLE block.
 */
export function addCardBridge(cardHtml: string, fontStyle: string = ""): string {
  const upgraded = upgradeLegacyCardStyle(cardHtml);
  const at = findBridgeInsertOffset(upgraded);
  return upgraded.slice(0, at) + CARD_BRIDGE_SCRIPT + fontStyle + upgraded.slice(at);
}

/**
 * The script of every computed card's figure, the first <svg> of the card. It shows the data-tip of the
 * mark under the pointer, also when a line is drawn over the mark and when the data-tip is on a <g> around
 * several marks, keeping the tooltip inside the figure; it zooms the figure on a pinch or a scroll with
 * Ctrl or Cmd held, while any other scroll scrolls the page around the card; it moves a zoomed figure by
 * dragging, inside the whole figure; and it shows the figure whole again on a double click.
 */
const CARD_FIGURE_SCRIPT = `<script>(() => {
  const svg = document.querySelector(".figure svg") ?? document.querySelector("svg");
  if (svg === null || svg.viewBox.baseVal === null || svg.viewBox.baseVal.width === 0) return;
  const figure = svg.closest(".figure") ?? svg.parentElement;
  if (getComputedStyle(figure).position === "static") figure.style.position = "relative";
  svg.style.userSelect = "none";
  const box = svg.viewBox.baseVal;
  const whole = { x: box.x, y: box.y, width: box.width, height: box.height };
  // When enlarged in a narrow window, keep the figure at a readable minimum width with sideways scrolling inside .figure.
  const minEnlargedWidth = Math.ceil(whole.width * ${MIN_ENLARGED_FIGURE_SCALE});
  const syncEnlargedSize = () => {
    const enlarged = document.documentElement.getAttribute("data-enlarged") === "true";
    if (enlarged) {
      figure.style.overflowX = "auto";
      svg.style.minWidth = minEnlargedWidth + "px";
    } else {
      figure.scrollLeft = 0;
      figure.style.overflowX = "";
      svg.style.minWidth = "";
    }
  };
  syncEnlargedSize();
  new MutationObserver(syncEnlargedSize).observe(document.documentElement, { attributes: true, attributeFilter: ["data-enlarged"] });
  const tip = document.createElement("div");
  tip.style.cssText = "position: absolute; pointer-events: none; padding: 2px 6px; border-radius: 4px; background: #000000; color: #ffffff; " +
    "font: 11px/1.4 Arial, Helvetica, sans-serif; white-space: nowrap;";
  tip.hidden = true;
  figure.append(tip);
  let drag = null;
  const scaleOf = () => box.width / svg.getBoundingClientRect().width;
  const isZoomed = () => box.width < whole.width * 0.9999;
  const keepInside = () => {
    box.x = Math.min(Math.max(box.x, whole.x), whole.x + whole.width - box.width);
    box.y = Math.min(Math.max(box.y, whole.y), whole.y + whole.height - box.height);
  };
  const findMark = (event) => {
    for (const element of document.elementsFromPoint(event.clientX, event.clientY)) {
      const mark = element.closest("[data-tip]");
      if (mark !== null && svg.contains(mark)) return mark;
    }
    return null;
  };
  const endDrag = () => (drag = null);
  svg.addEventListener("pointermove", (event) => {
    if (drag !== null) {
      box.x = drag.x - (event.clientX - drag.clientX) * scaleOf();
      box.y = drag.y - (event.clientY - drag.clientY) * scaleOf();
      keepInside();
    }
    const mark = drag === null ? findMark(event) : null;
    tip.hidden = mark === null;
    if (mark === null) return;
    const frame = figure.getBoundingClientRect();
    tip.textContent = mark.getAttribute("data-tip");
    const x = event.clientX - frame.left + figure.scrollLeft;
    const y = event.clientY - frame.top + figure.scrollTop;
    tip.style.left = Math.max(figure.scrollLeft, Math.min(x + 12, figure.scrollLeft + figure.clientWidth - tip.offsetWidth)) + "px";
    tip.style.top = Math.max(figure.scrollTop, y + 14 + tip.offsetHeight > figure.scrollTop + figure.clientHeight ? y - tip.offsetHeight - 8 : y + 14) + "px";
  });
  svg.addEventListener("pointerleave", () => (tip.hidden = true));
  svg.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !isZoomed()) return;
    drag = { clientX: event.clientX, clientY: event.clientY, x: box.x, y: box.y };
    svg.setPointerCapture(event.pointerId);
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) svg.addEventListener(type, endDrag);
  svg.addEventListener("wheel", (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const rect = svg.getBoundingClientRect();
    const factor = Math.min(Math.max(Math.exp(event.deltaY * 0.01), whole.width / 50 / box.width), whole.width / box.width);
    const pointX = box.x + (event.clientX - rect.left) * scaleOf();
    const pointY = box.y + (event.clientY - rect.top) * (box.height / rect.height);
    box.x = pointX - (pointX - box.x) * factor;
    box.y = pointY - (pointY - box.y) * factor;
    box.width *= factor;
    box.height *= factor;
    if (isZoomed()) keepInside();
    else Object.assign(box, whole);
  }, { passive: false });
  svg.addEventListener("dblclick", () => Object.assign(box, whole));
})();</script>`;

/** Appends the script of a computed card's figure at the end of the page, independent of any closing-tag text inside comments or strings. */
export function addFigureScript(cardHtml: string): string {
  return cardHtml + CARD_FIGURE_SCRIPT;
}
