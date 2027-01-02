import { isSeq, type YAMLMap } from "yaml";
import type { ScreenGeometry, ScreenPoint } from "../../generated/types";
import { decimal, numericAt, scalar, scalarAt } from "./yaml";

const BOX_TYPES = new Set([
  "HmiAlarmControl", "HmiBar", "HmiButton", "HmiCheckBox", "HmiCheckBoxGroup", "HmiClock",
  "HmiFaceplateContainer", "HmiGraphicView", "HmiGroup", "HmiIOField", "HmiListBox",
  "HmiRadioButtonGroup", "HmiRectangle", "HmiRoundedRectangle", "HmiScreenWindow",
  "HmiSlider", "HmiSymbolicIOField", "HmiSwitch", "HmiTextBox", "HmiTextItem", "HmiToggleSwitch", "HmiTrendControl",
]);

const shapeKinds: ReadonlyMap<string, ScreenGeometry["kind"]> = new Map([
  ["HmiLine", "line"],
  ["HmiPolyline", "polyline"],
  ["HmiPolygon", "polygon"],
  ["HmiCircle", "ellipse"],
  ["HmiEllipse", "ellipse"],
  ["HmiCircularArc", "arc"],
  ["HmiEllipticalArc", "arc"],
  ["HmiCircleSegment", "polygon"],
  ["HmiEllipseSegment", "polygon"],
]);

export function hasDedicatedGeometry(type: string): boolean {
  return BOX_TYPES.has(type) || shapeKinds.has(type);
}

export interface Transform {
  readonly cos: number;
  readonly sin: number;
  readonly x: number;
  readonly y: number;
}

export const identity: Transform = { cos: 1, sin: 0, x: 0, y: 0 };

function radians(degrees: number): number {
  return (degrees % 360) * (Math.PI / 180);
}

function apply({ cos, sin, x, y }: Transform, point: ScreenPoint): ScreenPoint {
  return { x: cos * point.x - sin * point.y + x, y: sin * point.x + cos * point.y + y };
}

export function translate(transform: Transform, x: number, y: number): Transform {
  return { ...transform, ...apply(transform, { x, y }) };
}

export function rotate(transform: Transform, data: YAMLMap, geometry: ScreenGeometry): Transform {
  const degrees = numericAt(data, "RotationAngle");
  if (degrees === undefined || degrees % 360 === 0) return transform;

  const pivotX = numericAt(data, "RotationCenterX") ?? 0;
  const pivotY = numericAt(data, "RotationCenterY") ?? 0;
  const centerX = geometry.x + geometry.width / 2;
  const centerY = geometry.y + geometry.height / 2;
  let x = centerX + pivotX;
  let y = centerY + pivotY;
  switch (scalarAt(data, "RotationCenterPlacement")) {
    case "AbsoluteToContainer":
    case "2":
      x = pivotX;
      y = pivotY;
      break;
    case "NormedFromCenter":
    case "1":
      x = centerX + pivotX * geometry.width / 2;
      y = centerY + pivotY * geometry.height / 2;
      break;
  }

  const angle = radians(degrees);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const offset = apply(transform, { x: (1 - cos) * x + sin * y, y: (1 - cos) * y - sin * x });
  return {
    cos: transform.cos * cos - transform.sin * sin,
    sin: transform.sin * cos + transform.cos * sin,
    ...offset,
  };
}

function coordinate(data: YAMLMap, name: string): number | undefined {
  return data.has(name) ? numericAt(data, name) : 0;
}

function position(data: YAMLMap): ScreenPoint | null {
  const x = coordinate(data, "Left");
  const y = coordinate(data, "Top");
  return x === undefined || y === undefined ? null : { x, y };
}

function box(data: YAMLMap, kind: "box" | "ellipse"): ScreenGeometry | null {
  const topLeft = position(data);
  const width = numericAt(data, "Width");
  const height = numericAt(data, "Height");
  if (!topLeft || width === undefined || width < 0 || height === undefined || height < 0) return null;
  return { kind, ...topLeft, width, height, points: null };
}

function fromPoints(kind: ScreenGeometry["kind"], points: ScreenPoint[]): ScreenGeometry | null {
  let x = Infinity;
  let y = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const point of points) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
    x = Math.min(x, point.x);
    y = Math.min(y, point.y);
    right = Math.max(right, point.x);
    bottom = Math.max(bottom, point.y);
  }
  const width = right - x;
  const height = bottom - y;
  return Number.isFinite(width) && Number.isFinite(height) ? { kind, x, y, width, height, points } : null;
}

function line(data: YAMLMap): ScreenGeometry | null {
  const origin = position(data);
  const x1 = coordinate(data, "X1");
  const y1 = coordinate(data, "Y1");
  const x2 = coordinate(data, "X2");
  const y2 = coordinate(data, "Y2");
  if (!origin || x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) return null;
  return fromPoints("line", [{ x: origin.x + x1, y: origin.y + y1 }, { x: origin.x + x2, y: origin.y + y2 }]);
}

function polyline(data: YAMLMap, kind: "polyline" | "polygon", minimum: number): ScreenGeometry | null {
  const origin = position(data);
  const values = data.get("Points", true);
  if (!origin || !isSeq(values) || values.items.length < minimum) return null;
  const points: ScreenPoint[] = [];
  for (const item of values.items) {
    const parts = scalar(item)?.split(",");
    if (parts?.length !== 2) return null;
    const x = decimal(parts[0]);
    const y = decimal(parts[1]);
    if (x === undefined || y === undefined) return null;
    points.push({ x: origin.x + x, y: origin.y + y });
  }
  return fromPoints(kind, points);
}

interface Sweep {
  start: number;
  range: number;
}

// Keep the signed sweep until the enclosing group's rotation is known.
type LocalGeometry = ScreenGeometry & { sweep?: Sweep };
type ScreenSize = { width: number; height: number };

function ellipsePoints(
  x: number, y: number, rx: number, ry: number, { start, range }: Sweep, transform: Transform, screen?: ScreenSize,
): ScreenPoint[] {
  const length = Math.abs(range);
  const direction = Math.sign(range);
  const steps = Math.max(1, Math.ceil(length / 8));
  const offsets = Array.from({ length: steps + 1 }, (_, index) => length * index / steps);
  const crossings = [0, length];
  const center = apply(transform, { x, y });
  const { cos, sin } = transform;
  function insert(degrees: number, crossing = false): void {
    const offset = ((degrees - start) * direction % 360 + 360) % 360;
    if (!(offset > 0 && offset < length)) return;
    if (crossing) crossings.push(offset);
    if (!offsets.some((value) => Math.abs(value - offset) < 1e-12)) offsets.push(offset);
  }
  // Each screen axis is origin + amplitude * cos(t - maximum). Split at its
  // extrema and at each frame edge so that no chord cuts across a corner.
  function splitAxis(a: number, b: number, origin: number, size?: number): void {
    const amplitude = Math.hypot(a, b);
    if (!(amplitude > 0) || !Number.isFinite(amplitude)) return;
    const maximum = Math.atan2(b, a) * 180 / Math.PI;
    insert(maximum);
    insert(maximum + 180);
    if (size === undefined) return;
    for (const edge of size > 0 ? [0, size] : [0]) {
      const ratio = (edge - origin) / amplitude;
      if (!Number.isFinite(ratio) || Math.abs(ratio) > 1) continue;
      const angle = Math.acos(ratio) * 180 / Math.PI;
      insert(maximum - angle, true);
      insert(maximum + angle, true);
    }
  }
  splitAxis(cos * rx, -sin * ry, center.x, screen?.width);
  splitAxis(sin * rx, cos * ry, center.y, screen?.height);
  // Even a very short overlap must have an interior sample, not just two
  // boundary contacts. Reuse an existing sample whenever possible.
  crossings.sort((a, b) => a - b);
  for (let i = 1; i < crossings.length && crossings.length > 2; i++) {
    const from = crossings[i - 1]!;
    const to = crossings[i]!;
    if (to - from > 1e-12 && !offsets.some((v) => v > from && v < to)) offsets.push((from + to) / 2);
  }
  return offsets.sort((a, b) => a - b).map((offset) => {
    const angle = radians(start + direction * offset);
    return { x: x + rx * Math.cos(angle), y: y + ry * Math.sin(angle) };
  });
}

function ellipse(data: YAMLMap, kind: "ellipse" | "arc" | "polygon"): LocalGeometry | null {
  const x = numericAt(data, "CenterX");
  const y = numericAt(data, "CenterY");
  const radius = numericAt(data, "Radius");
  const rx = numericAt(data, "RadiusX") ?? radius;
  const ry = numericAt(data, "RadiusY") ?? radius;
  if (x === undefined || y === undefined || rx === undefined || rx <= 0 || ry === undefined || ry <= 0) {
    return kind === "ellipse" ? box(data, kind) : null;
  }
  const bounds = { kind, x: x - rx, y: y - ry, width: 2 * rx, height: 2 * ry };
  if (kind === "ellipse") return { ...bounds, points: null };
  const sweep = {
    // Matches the measured screen defaults for both arcs and ellipse segments.
    start: (numericAt(data, "StartAngle") ?? 270) % 360,
    range: Math.max(-360, Math.min(360, numericAt(data, "AngleRange") ?? 90)),
  };
  const samples = ellipsePoints(x, y, rx, ry, sweep, identity);
  return { ...bounds, sweep, points: kind === "polygon" ? [{ x, y }, ...samples] : samples };
}

export function localGeometry(data: YAMLMap, type: string): LocalGeometry | null {
  const kind = shapeKinds.get(type);
  switch (kind) {
    case "line": return line(data);
    case "polyline": return polyline(data, kind, 2);
    case "polygon": return type === "HmiPolygon" ? polyline(data, kind, 3) : ellipse(data, kind);
    case "ellipse":
    case "arc": return ellipse(data, kind);
    default: return box(data, "box");
  }
}

export function screenGeometry(local: LocalGeometry, transform: Transform, screen?: ScreenSize): ScreenGeometry | null {
  const { x, y, width, height } = local;
  const rotated = Math.abs(transform.sin) > 1e-12 || Math.abs(transform.cos - 1) > 1e-12;
  if ((rotated && local.kind === "ellipse") || (local.sweep && (rotated || screen))) {
    const center = { x: x + width / 2, y: y + height / 2 };
    const sweep = local.sweep ?? { start: 0, range: 360 };
    const boundary = ellipsePoints(center.x, center.y, width / 2, height / 2, sweep, transform, screen);
    if (local.kind === "polygon") boundary.unshift(center);
    return fromPoints(local.kind === "arc" ? "arc" : "polygon", boundary.map((point) => apply(transform, point)));
  }
  if (local.points) return fromPoints(local.kind, local.points.map((point) => apply(transform, point)));
  if (rotated) {
    const boundary = [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }];
    return fromPoints("polygon", boundary.map((point) => apply(transform, point)));
  }
  const topLeft = apply(transform, { x, y });
  return Number.isFinite(topLeft.x + width) && Number.isFinite(topLeft.y + height) ? { ...local, ...topLeft } : null;
}
