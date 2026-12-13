import type { LineEnd, RenderItem, RenderPoint } from "../normalize";

type LineItem = Pick<RenderItem, "kind" | "box" | "points" | "arc"> & {
  style: Pick<RenderItem["style"], "lineStart" | "lineEnd" | "strokeWidth">;
};

interface LineDecoration {
  start: string | undefined;
  end: string | undefined;
  points?: readonly RenderPoint[];
  arc?: NonNullable<RenderItem["arc"]>;
}

// Relative to the stroke width, with the original endpoint at the centre.
const arrowLengthFactor = 3;
const arrowWidthFactor = 3;
const radiansPerDegree = Math.PI / 180;
const fullTurn = 2 * Math.PI;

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

function vector(x: number, y: number) {
  const length = Math.hypot(x, y);
  return { x: x / length, y: y / length, length };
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

function shaftInset(cap: LineEnd, width: number): number {
  if (cap === "line") return 0;
  const factor = cap === "circle" || cap === "empty-circle" ? arrowWidthFactor : arrowLengthFactor;
  return width * factor / 2;
}

function clampInsets(length: number, start: number, end: number): [number, number] {
  const total = start + end;
  return total > length ? [length * (start / total), length * (end / total)] : [start, end];
}

function dot(first: RenderPoint, second: RenderPoint): number {
  return first.x * second.x + first.y * second.y;
}

function firstCrossing(radial: RenderPoint, tangent: RenderPoint, axis: RenderPoint, distance: number): number {
  // The ellipse displacement along this axis is sin(d) * travel + (cos(d) - 1) * radius.
  const travel = dot(tangent, axis);
  const radius = dot(radial, axis);
  const amplitude = Math.hypot(travel, radius);
  const ratio = (distance + radius) / amplitude;
  if (amplitude === 0 || ratio > 1) return Infinity;
  const peak = Math.atan2(travel, radius);
  return Math.max(0, (peak < 0 ? peak + fullTurn : peak) - Math.acos(Math.max(-1, ratio)));
}

function arcInset(
  cap: LineEnd, width: number, rx: number, ry: number, theta: number,
  outward: ReturnType<typeof vector>, sweepDegrees: number,
): number {
  if (cap === "line") return 0;
  const radial = { x: rx * Math.cos(theta), y: ry * Math.sin(theta) };
  const inward = { x: -outward.x, y: -outward.y };
  const normal = { x: -inward.y, y: inward.x };
  const tangent = { x: inward.x * outward.length, y: inward.y * outward.length };
  const inset = shaftInset(cap, width);
  if (cap === "circle" || cap === "empty-circle") {
    // The inscribed square keeps the shaft connected to the approximate circle
    // even when a flat curve leaves mainly sideways.
    const axes = [inward, normal, outward, { x: -normal.x, y: -normal.y }];
    const crossings = axes.map((axis) => firstCrossing(radial, tangent, axis, inset / Math.SQRT2));
    return Math.min(sweepDegrees, Math.min(...crossings) / radiansPerDegree);
  }

  // A strongly curved shaft can leave the triangle through a side before it reaches the base.
  const slope = (cap === "reversed-arrow" ? 1 : -1) * arrowWidthFactor / (2 * arrowLengthFactor);
  const left = offset(normal, inward, slope);
  const right = offset({ x: -normal.x, y: -normal.y }, inward, slope);
  const sideDistance = width * (arrowWidthFactor / 4);
  const base = firstCrossing(radial, tangent, inward, inset);
  return Math.min(sweepDegrees, Math.min(base, firstCrossing(radial, tangent, left, sideDistance),
    firstCrossing(radial, tangent, right, sideDistance)) / radiansPerDegree);
}

function pointDecoration(
  points: readonly RenderPoint[], lineStart: LineEnd, lineEnd: LineEnd, width: number,
): LineDecoration | undefined {
  const start = points[0]!;
  const end = points.at(-1)!;
  const first = points.findIndex(({ x, y }) => x !== start.x || y !== start.y);
  if (first < 0) return undefined;
  const last = points.findLastIndex(({ x, y }) => x !== end.x || y !== end.y);
  const next = points[first]!;
  const previous = points[last]!;
  const startDirection = vector(start.x - next.x, start.y - next.y);
  const endDirection = vector(end.x - previous.x, end.y - previous.y);
  const startInset = shaftInset(lineStart, width);
  const endInset = shaftInset(lineEnd, width);
  // Both caps trim the same segment if there are no intermediate vertices.
  const [trimStart, trimEnd] = first > last
    ? clampInsets(startDirection.length, startInset, endInset)
    : [Math.min(startInset, startDirection.length), Math.min(endInset, endDirection.length)];

  return {
    points: [
      offset(start, startDirection, -trimStart),
      ...points.slice(first, last + 1),
      offset(end, endDirection, -trimEnd),
    ],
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
  const [trimStart, trimEnd] = clampInsets(length,
    arcInset(lineStart, width, rx, ry, startTheta, startTangent, length),
    arcInset(lineEnd, width, rx, ry, endTheta, endTangent, length));
  return {
    arc: { startAngle: start + sweep * trimStart, angleRange: sweep * Math.max(0, length - trimStart - trimEnd) },
    start: capPath(lineStart, arcPoint(rx, ry, start), startTangent, width),
    end: capPath(lineEnd, arcPoint(rx, ry, end), endTangent, width),
  };
}

/** Cap paths and the shortened shaft, all in the item coordinate system. */
export function lineEnds(item: LineItem): LineDecoration | undefined {
  const { lineStart = "line", lineEnd = "line", strokeWidth } = item.style;
  if (strokeWidth <= 0 || !Number.isFinite(strokeWidth * Math.max(arrowLengthFactor, arrowWidthFactor)) ||
      lineStart === "line" && lineEnd === "line") return undefined;

  if (item.kind === "circular-arc" || item.kind === "elliptical-arc") {
    return arcDecoration(item, lineStart, lineEnd, strokeWidth);
  }
  if (item.kind !== "line" && item.kind !== "polyline") return undefined;
  const [start, end] = item.points ?? [];
  const points = item.kind === "polyline" && item.points && item.points.length >= 2 ? item.points : [
    start ?? { x: 0, y: 0 }, end ?? { x: item.box.width, y: item.box.height },
  ];
  return pointDecoration(points, lineStart, lineEnd, strokeWidth);
}
