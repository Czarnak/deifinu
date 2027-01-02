import type { ScreenGeometry, ScreenPoint } from "../generated/types";

type Size = { width: number; height: number };

// In screen units. Inset the screen for filled objects and expand it for line contact.
const epsilon = 1e-8;

function segmentIntersects(a: ScreenPoint, b: ScreenPoint, size: Size, inset: number): boolean {
  // Clip the segment's parameter interval [0, 1] against each pair of screen edges.
  let first = 0;
  let last = 1;
  for (const axis of ["x", "y"] as const) {
    const far = (axis === "x" ? size.width : size.height) - inset;
    const delta = b[axis] - a[axis];
    if (delta === 0) {
      if (a[axis] < inset || a[axis] > far) return false;
      continue;
    }
    const t0 = (inset - a[axis]) / delta;
    const t1 = (far - a[axis]) / delta;
    first = Math.max(first, Math.min(t0, t1));
    last = Math.min(last, Math.max(t0, t1));
    if (first > last) return false;
  }
  return true;
}

function polygonIntersects(points: readonly ScreenPoint[], size: Size): boolean {
  const first = points[0];
  let previous = points.at(-1);
  if (!first || !previous || points.length < 3) return false;

  // A collapsed box can have nonzero bounds on both axes after rotation.
  const second = points.find((p) => Math.hypot(p.x - first.x, p.y - first.y) > epsilon);
  if (!second) return false;
  const dx = second.x - first.x;
  const dy = second.y - first.y;
  const threshold = epsilon * Math.hypot(dx, dy);
  if (!points.some((p) => Math.abs(dx * (p.y - first.y) - dy * (p.x - first.x)) > threshold)) return false;

  // With no boundary crossing, the entire screen may still lie inside the polygon.
  const x = size.width / 2;
  const y = size.height / 2;
  let containsCenter = false;
  for (const point of points) {
    if (segmentIntersects(previous, point, size, epsilon)) return true;
    if ((point.y > y) !== (previous.y > y)) {
      const crossing = previous.x + (point.x - previous.x) * (y - previous.y) / (point.y - previous.y);
      if (crossing > x) containsCenter = !containsCenter;
    }
    previous = point;
  }
  return containsCenter;
}

/** Projected paths are in screen coordinates. Only polygons have a closing segment. */
export function intersectsScreen(geometry: ScreenGeometry, size: Size): boolean {
  const { kind, x, y, width, height, points } = geometry;
  if (kind === "box" || kind === "ellipse") {
    if (width <= 0 || height <= 0 || x + width <= epsilon || y + height <= epsilon ||
        x >= size.width - epsilon || y >= size.height - epsilon) return false;
    if (kind === "box") return true;
    // Test the nearest screen point in the ellipse's unit-circle coordinates.
    const cx = x + width / 2;
    const cy = y + height / 2;
    const dx = Math.max(0, epsilon - cx, cx - (size.width - epsilon));
    const dy = Math.max(0, epsilon - cy, cy - (size.height - epsilon));
    return Math.hypot(dx / (width / 2), dy / (height / 2)) < 1;
  }
  if (!points?.length) return false;
  if (kind === "polygon") return polygonIntersects(points, size);
  let previous = points[0];
  for (const point of points) {
    if (previous && segmentIntersects(previous, point, size, -epsilon)) return true;
    previous = point;
  }
  return false;
}
