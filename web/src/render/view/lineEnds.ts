import type { LineEnd, RenderItem, RenderPoint } from "../normalize";

type LineItem = Pick<RenderItem, "kind" | "box" | "points" | "arc"> & {
  style: Pick<RenderItem["style"], "lineStart" | "lineEnd" | "strokeWidth">;
};

interface LineDecoration {
  start: string | undefined;
  end: string | undefined;
}

// Relative to the stroke width, with the original endpoint at the centre.
const arrowLengthFactor = 3;
const arrowWidthFactor = 3;

function radians(degrees: number): number {
  return (degrees % 360) * Math.PI / 180;
}

export function arcPoint(rx: number, ry: number, angle: number): RenderPoint {
  const theta = radians(angle);
  return { x: rx + rx * Math.cos(theta), y: ry + ry * Math.sin(theta) };
}

function offset(point: RenderPoint, direction: RenderPoint, distance: number): RenderPoint {
  return { x: point.x + direction.x * distance, y: point.y + direction.y * distance };
}

function vector(x: number, y: number): RenderPoint {
  const length = Math.hypot(x, y);
  return { x: x / length, y: y / length };
}

function pointText({ x, y }: RenderPoint): string {
  return `${x} ${y}`;
}

function trianglePath(tip: RenderPoint, left: RenderPoint, right: RenderPoint): string {
  return `M ${pointText(tip)} L ${pointText(left)} L ${pointText(right)} Z`;
}

function circlePath({ x, y }: RenderPoint, radius: number): string {
  const arc = `A ${radius} ${radius} 0 0 1`;
  return `M ${x - radius} ${y} ${arc} ${x + radius} ${y} ${arc} ${x - radius} ${y} Z`;
}

function capPath(cap: LineEnd, point: RenderPoint, outward: RenderPoint, width: number): string | undefined {
  if (cap === "line") return undefined;
  const halfWidth = width * arrowWidthFactor / 2;
  if (cap === "circle" || cap === "empty-circle") {
    const circle = circlePath(point, halfWidth);
    return cap === "circle" ? circle : `${circle} ${circlePath(point, halfWidth / 2)}`;
  }

  const halfLength = width * arrowLengthFactor / 2;
  const direction = cap === "reversed-arrow" ? -halfLength : halfLength;
  const base = offset(point, outward, -direction);
  const normal = { x: -outward.y, y: outward.x };
  const tip = offset(point, outward, direction);
  const left = offset(base, normal, halfWidth);
  const right = offset(base, normal, -halfWidth);
  const triangle = trianglePath(tip, left, right);
  if (cap !== "empty-arrow") return triangle;

  // Cut an inner triangle from the approximate outline using even-odd fill.
  const innerBase = offset(point, outward, -halfLength * 2 / 3);
  const innerTip = offset(point, outward, halfLength / 3);
  return `${triangle} ${trianglePath(innerTip, offset(innerBase, normal, halfWidth / 2),
    offset(innerBase, normal, -halfWidth / 2))}`;
}

function pointDecoration(
  points: readonly RenderPoint[], lineStart: LineEnd, lineEnd: LineEnd, width: number,
): LineDecoration | undefined {
  const start = points[0]!;
  const end = points.at(-1)!;
  const next = points.find(({ x, y }) => x !== start.x || y !== start.y);
  if (!next) return undefined;
  const previous = points.findLast(({ x, y }) => x !== end.x || y !== end.y)!;
  const startDirection = vector(start.x - next.x, start.y - next.y);
  const endDirection = vector(end.x - previous.x, end.y - previous.y);

  return {
    start: capPath(lineStart, start, startDirection, width),
    end: capPath(lineEnd, end, endDirection, width),
  };
}

function arcDecoration({ box, arc }: LineItem, lineStart: LineEnd, lineEnd: LineEnd, width: number):
  LineDecoration | undefined {
  const rx = box.width / 2;
  const ry = box.height / 2;
  const start = (arc?.startAngle ?? 0) % 360;
  const range = arc?.angleRange ?? 90;
  if (rx === 0 || ry === 0 || range === 0) return undefined;
  const sweep = Math.sign(range);
  const length = Math.min(Math.abs(range), 360);
  const end = start + sweep * length;
  const startTheta = radians(start);
  const endTheta = radians(end);
  // SVG angles increase clockwise. The start points away from the sweep and
  // the end points along it, including when the sweep is negative.
  const startTangent = vector(sweep * rx * Math.sin(startTheta), -sweep * ry * Math.cos(startTheta));
  const endTangent = vector(-sweep * rx * Math.sin(endTheta), sweep * ry * Math.cos(endTheta));
  return {
    start: capPath(lineStart, arcPoint(rx, ry, start), startTangent, width),
    end: capPath(lineEnd, arcPoint(rx, ry, end), endTangent, width),
  };
}

/** Cap paths in the item coordinate system. They paint over the full shaft. */
export function lineEnds(item: LineItem): LineDecoration | undefined {
  const { lineStart = "line", lineEnd = "line", strokeWidth } = item.style;
  if (strokeWidth <= 0 || !Number.isFinite(strokeWidth * Math.max(arrowLengthFactor, arrowWidthFactor)) ||
      lineStart === "line" && lineEnd === "line") return undefined;

  if (item.kind === "circular-arc" || item.kind === "elliptical-arc") {
    return arcDecoration(item, lineStart, lineEnd, strokeWidth);
  }
  if (item.kind === "polyline") {
    return item.points && item.points.length >= 2 ? pointDecoration(item.points, lineStart, lineEnd, strokeWidth) : undefined;
  }
  if (item.kind !== "line") return undefined;
  const [start, end] = item.points ?? [];
  const points = [
    start ?? { x: 0, y: 0 }, end ?? { x: item.box.width, y: item.box.height },
  ];
  return pointDecoration(points, lineStart, lineEnd, strokeWidth);
}
