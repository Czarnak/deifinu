import { borderBox, clippedCenter, containsPoint, type BorderBox, type ClientPoint } from "./operatorGeometry";

// The diagnostic view exposes overflow visually. The native screen and embedded
// viewports remain the operator input boundaries, regardless of pan or zoom.
const clips = "[data-render-screen], [data-render-embed], .render-embed, .script-popup-layer";
type Measurements = Map<Element, BorderBox>;

function measured(element: Element, cache?: Measurements): BorderBox {
  const cached = cache?.get(element);
  if (cached) return cached;
  const box = borderBox(element);
  cache?.set(element, box);
  return box;
}

function operatorFrames(element: Element, cache?: Measurements): BorderBox[] | null {
  const root = element.closest("[data-render-screen]");
  if (!root || root.getAttribute("data-operator-boundary") === "off") return null;
  const screen = measured(root, cache);
  // A non-layout document has no geometry. In a laid-out scene even a
  // collapsed clip matters and must exclude all operator input.
  if (!screen.rect.width && !screen.rect.height && !root.ownerDocument.documentElement.getClientRects().length) return null;
  const frames: BorderBox[] = [];
  for (let frame = element.closest(clips); frame; frame = frame.parentElement?.closest(clips) ?? null) {
    frames.push(frame === root ? screen : measured(frame, cache));
  }
  return frames;
}

/** Use the client point before rounding it to integer coordinates for a script. */
export function acceptsOperatorPoint(element: Element, point: ClientPoint): boolean {
  return operatorFrames(element)?.every((frame) => containsPoint(frame, point)) ?? true;
}

export function acceptsOperatorFocus(element: Element, cache?: Measurements): boolean {
  const frames = operatorFrames(element, cache);
  return !frames || clippedCenter(measured(element, cache), frames) !== null;
}

export function operatorCenter(element: Element): ClientPoint {
  const frames = operatorFrames(element);
  const box = measured(element);
  const center = frames && clippedCenter(box, frames);
  if (center) return center;
  const { rect } = box;
  return { clientX: (rect.left + rect.right) / 2, clientY: (rect.top + rect.bottom) / 2 };
}

/** Batch reads before focus or attribute writes. Keep the item wrapper available
 * for hit testing even if its native input must not accept programmatic focus. */
export function syncOperatorFocus(surface: HTMLElement): void {
  const cache: Measurements = new Map();
  const targets = surface.querySelectorAll<HTMLElement>('[data-operator-tab], input, button, [role="slider"]');
  const focus = Array.from(targets, (target) => ({ target, allowed: acceptsOperatorFocus(target, cache) }));
  for (const { target, allowed } of focus) {
    if (!allowed && target.ownerDocument.activeElement === target) target.blur();
    const tab = target.dataset.operatorTab;
    if (tab !== undefined) {
      if (!allowed) target.removeAttribute("tabindex");
      else if (target.getAttribute("tabindex") !== tab) target.setAttribute("tabindex", tab);
    } else if (target.inert !== !allowed) target.inert = !allowed;
  }
}

/** Capture before native script listeners and React controls. Leave pointermove
 * and release alone so drags can surrender capture and pair an earlier Down. */
export function guardOperatorInput(surface: HTMLElement, inspect: (id: string) => void): () => void {
  let exteriorPress = false;
  function block(event: Event) {
    event.preventDefault();
    event.stopPropagation();
  }
  function pointerDown(event: PointerEvent) {
    if (!(event.target instanceof Element)) return;
    const exterior = !acceptsOperatorPoint(event.target, event);
    if (event.button === 0) exteriorPress = exterior;
    if (!exterior) return;
    block(event);
    const id = event.target.closest<HTMLElement>("[data-render-item]")?.dataset.renderItem;
    if (event.button === 0 && id) inspect(id);
  }
  function mouse(event: MouseEvent) {
    if (!(event.target instanceof Element)) return;
    // A keyboard-activated native button synthesizes a click at (0, 0).
    if (event.type === "click" && event.detail === 0 && !event.clientX && !event.clientY) {
      if (!acceptsOperatorFocus(event.target)) block(event);
      return;
    }
    if ((event.type === "click" && exteriorPress) || !acceptsOperatorPoint(event.target, event)) block(event);
  }
  function touch(event: TouchEvent) {
    const point = event.changedTouches[0];
    if (point && event.target instanceof Element && !acceptsOperatorPoint(event.target, point)) block(event);
  }
  function focus(event: FocusEvent) {
    if (!(event.target instanceof HTMLElement) || acceptsOperatorFocus(event.target)) return;
    block(event);
    event.target.blur();
  }
  const capture = { capture: true, passive: false };
  surface.addEventListener("pointerdown", pointerDown, true);
  surface.addEventListener("focusin", focus, true);
  surface.addEventListener("touchstart", touch, capture);
  const actions = ["mousedown", "click", "contextmenu", "wheel"] as const;
  for (const type of actions) surface.addEventListener(type, mouse, capture);
  return () => {
    surface.removeEventListener("pointerdown", pointerDown, true);
    surface.removeEventListener("focusin", focus, true);
    surface.removeEventListener("touchstart", touch, true);
    for (const type of actions) surface.removeEventListener(type, mouse, true);
  };
}
