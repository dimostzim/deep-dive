const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 8;

/**
 * Where a fixed popover goes for its trigger: right-aligned below it, above it when there is no room below,
 * and kept inside the window.
 */
export function placePopover(trigger: HTMLElement, popover: HTMLElement): { top: number; left: number } {
  const anchorRect = trigger.getBoundingClientRect();
  const popoverRect = popover.getBoundingClientRect();
  const width = popoverRect.width;
  const height = popoverRect.height;

  const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
  const left = Math.min(Math.max(VIEWPORT_MARGIN, anchorRect.right - width), maxLeft);

  const belowTop = anchorRect.bottom + ANCHOR_GAP;
  const aboveTop = anchorRect.top - height - ANCHOR_GAP;
  const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN);
  const preferredTop =
    belowTop + height <= window.innerHeight - VIEWPORT_MARGIN ? belowTop : aboveTop >= VIEWPORT_MARGIN ? aboveTop : belowTop;
  const top = Math.min(Math.max(VIEWPORT_MARGIN, preferredTop), maxTop);
  return { top, left };
}
