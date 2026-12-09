// How a card file is served to its frame: in an opaque origin that runs scripts but cannot reach
// the app or other cards, with a small script that passes the card's height, theme and drags, asks
// the window to close the enlarged card on Escape, and keeps links from navigating the frame.

import { CARD_CLOSE_MESSAGE, CARD_DRAG_MESSAGE, CARD_HEIGHT_MESSAGE, CARD_THEME_MESSAGE } from "../shared/api.ts";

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
    if (event.source === parent && event.data && event.data.type === ${JSON.stringify(CARD_THEME_MESSAGE)}) setTheme(event.data.theme);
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

/** Puts the bridge script first in the card's head, or after the doctype when the card has no head tag. */
export function addCardBridge(cardHtml: string): string {
  const anchor = /<head\b[^>]*>/i.exec(cardHtml) ?? /^\s*<!doctype[^>]*>/i.exec(cardHtml);
  const at = anchor === null ? 0 : anchor.index + anchor[0].length;
  return cardHtml.slice(0, at) + CARD_BRIDGE_SCRIPT + cardHtml.slice(at);
}
