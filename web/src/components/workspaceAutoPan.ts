import type { ScreenPoint } from "../generated/types";

type Pane = Pick<DOMRect, "left" | "top" | "width" | "height">;

function penetration(offset: number, extent: number): number {
  const band = Math.min(30, extent / 4);
  if (band <= 0) return 0;
  if (offset < band) return Math.max(-1, offset / band - 1);
  if (offset > extent - band) return Math.min(1, (offset - extent + band) / band);
  return 0;
}

/** CSS pixels per elapsed frame. A delayed frame must not fling the selection. */
export function edgeDelta(pane: Pane, point: ScreenPoint, ms: number): ScreenPoint {
  const x = penetration(point.x - pane.left, pane.width);
  const y = penetration(point.y - pane.top, pane.height);
  const distance = 0.65 * Math.min(40, Math.max(0, ms)) / Math.max(1, Math.hypot(x, y));
  return { x: x * distance, y: y * distance };
}

/** One loop per canvas, shared by captured pointer edits and native drags. */
export function createAutoPan() {
  let frame: number | null = null;
  let previous = 0;
  let remaining = { x: 0, y: 0 };
  let active: { element: HTMLElement; point: ScreenPoint; redraw?: (() => void) | undefined } | null = null;

  function stop() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    active = null;
    remaining = { x: 0, y: 0 };
  }

  function tick(now: number) {
    frame = null;
    if (!active) return;
    const { element, point, redraw } = active;
    const rect = element.getBoundingClientRect();
    const delta = edgeDelta({
      left: rect.left + element.clientLeft, top: rect.top + element.clientTop,
      width: element.clientWidth, height: element.clientHeight,
    }, point, Math.max(1, now - previous));
    previous = now;
    const x = element.scrollLeft;
    const y = element.scrollTop;
    const canScroll = (value: number, max: number, step: number) => step < 0 ? value > 0 : step > 0 && value < max;
    const horizontal = canScroll(x, element.scrollWidth - element.clientWidth, delta.x);
    const vertical = canScroll(y, element.scrollHeight - element.clientHeight, delta.y);
    if (!horizontal && !vertical) return stop();

    // Carry subpixel motion across frames on browsers with integer scroll offsets.
    const left = horizontal ? x + delta.x + remaining.x : x;
    const top = vertical ? y + delta.y + remaining.y : y;
    element.scrollLeft = left;
    element.scrollTop = top;
    const residue = (n: number) => Math.abs(n) < 1 ? n : 0;
    remaining = { x: residue(left - element.scrollLeft), y: residue(top - element.scrollTop) };
    if (x !== element.scrollLeft || y !== element.scrollTop) redraw?.();
    if (active) frame = requestAnimationFrame(tick);
  }

  function track(element: HTMLElement, point: ScreenPoint, redraw?: () => void) {
    if (typeof requestAnimationFrame === "undefined") return;
    active = { element, point, redraw };
    if (frame !== null) return;
    previous = performance.now();
    frame = requestAnimationFrame(tick);
  }

  return { track, stop };
}
