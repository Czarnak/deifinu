export type ClientPoint = Pick<MouseEvent, "clientX" | "clientY">;
type Point = { x: number; y: number };
export interface BorderBox {
  rect: DOMRect;
  corners?: Point[];
}

function layoutSize(element: Element) {
  const style = getComputedStyle(element);
  const px = (value: string) => parseFloat(value) || 0;
  const width = px(style.width);
  const height = px(style.height);
  if (style.boxSizing === "border-box") return { width, height };
  return {
    width: width + px(style.paddingLeft) + px(style.paddingRight) + px(style.borderLeftWidth) + px(style.borderRightWidth),
    height: height + px(style.paddingTop) + px(style.paddingBottom) + px(style.borderTopWidth) + px(style.borderBottomWidth),
  };
}

/** ScreenScene rotates items and can stretch embedded screens independently
 * along each axis. Compose their edge vectors from the inside out. Translations
 * and arbitrary rotation pivots are already reflected in the measured center. */
export function borderBox(element: Element): BorderBox {
  const rect = element.getBoundingClientRect();
  if (!rect.width || !rect.height || !element.closest('[style*="rotate("], [style*="matrix("]')) return { rect };
  const { width, height } = layoutSize(element);
  if (!width || !height) return { rect, corners: [] };
  const matrix = new DOMMatrix();
  for (let node: Element | null = element; node; node = node.parentElement) {
    if (!(node instanceof HTMLElement) || !node.style.transform) continue;
    const transform = node.style.transform.includes("%") ? getComputedStyle(node).transform : node.style.transform;
    matrix.preMultiplySelf(new DOMMatrixReadOnly(transform));
  }
  const u = { x: width * matrix.a, y: width * matrix.b };
  const v = { x: height * matrix.c, y: height * matrix.d };
  if (!(matrix.a * matrix.d - matrix.b * matrix.c > 0)) return { rect, corners: [] };
  // Align with actual client bounds, including viewer zoom and layout rounding.
  const sx = rect.width / (Math.abs(u.x) + Math.abs(v.x));
  const sy = rect.height / (Math.abs(u.y) + Math.abs(v.y));
  const corner = (i: number, j: number) => ({
    x: (rect.left + rect.right + sx * (i * u.x + j * v.x)) / 2,
    y: (rect.top + rect.bottom + sy * (i * u.y + j * v.y)) / 2,
  });
  return { rect, corners: [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)] };
}

function side(a: Point, b: Point, p: Point): number {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

export function containsPoint({ rect, corners }: BorderBox, { clientX: x, clientY: y }: ClientPoint): boolean {
  if (!corners) return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
  return corners.length > 0 && corners.every((a, i) => {
    const distance = side(a, corners[(i + 1) % corners.length]!, { x, y });
    return i === 1 || i === 2 ? distance > 0 : distance >= 0;
  });
}

function polygon({ rect, corners }: BorderBox): Point[] {
  const { left, right, top, bottom } = rect;
  return corners ?? [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }];
}

function clipEdge(points: Point[], a: Point, b: Point): Point[] {
  const result: Point[] = [];
  let previous = points.at(-1)!;
  let before = side(a, b, previous);
  for (const point of points) {
    const after = side(a, b, point);
    if ((before < 0) !== (after < 0)) {
      const t = before / (before - after);
      result.push({ x: previous.x + t * (point.x - previous.x), y: previous.y + t * (point.y - previous.y) });
    }
    if (after >= 0) result.push(point);
    previous = point;
    before = after;
  }
  return result;
}

/** Pick an interior keyboard activation point only for a positive-area intersection. */
export function clippedCenter(target: BorderBox, frames: BorderBox[]): ClientPoint | null {
  let { left, right, top, bottom } = target.rect;
  for (const { rect } of frames) {
    left = Math.max(left, rect.left);
    right = Math.min(right, rect.right);
    top = Math.max(top, rect.top);
    bottom = Math.min(bottom, rect.bottom);
  }
  if (!(left < right && top < bottom)) return null;
  if (!target.corners && !frames.some((frame) => frame.corners)) {
    return { clientX: (left + right) / 2, clientY: (top + bottom) / 2 };
  }
  let points = polygon(target);
  if (!points.length) return null;
  for (const frame of frames) {
    const clip = polygon(frame);
    if (!clip.length) return null;
    for (const [i, a] of clip.entries()) {
      points = clipEdge(points, a, clip[(i + 1) % clip.length]!);
      if (points.length < 3) return null;
    }
  }
  // A convex polygon's vertex average lies inside. Ignore numerical noise at tangencies.
  let area = 0, x = 0, y = 0;
  for (const [i, p] of points.entries()) {
    area += side(points[0]!, p, points[(i + 1) % points.length]!);
    x += p.x;
    y += p.y;
  }
  return area > 1e-8 ? { clientX: x / points.length, clientY: y / points.length } : null;
}
