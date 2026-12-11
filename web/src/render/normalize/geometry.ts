import { defaultAngleRange } from "../defaults";
import type { RenderProperties } from "./properties";
import type { RenderBox, RenderItem, RenderKind, RenderPoint, RenderTransform } from "./types";
import { numberValue, parsePivotPlacement, parsePoints } from "./values";

type Geometry = Pick<RenderItem, "box" | "points" | "arc" | "transform">;

const ellipseKinds = new Set<RenderKind>([
  "circle", "ellipse", "circular-arc", "elliptical-arc", "circular-segment", "elliptical-segment",
]);
const arcKinds = new Set<RenderKind>([
  "circular-arc", "elliptical-arc", "circular-segment", "elliptical-segment",
]);
const geometryProperties = new Set([
  "Left", "Top", "Width", "Height", "Points", "X1", "Y1", "X2", "Y2", "CenterX", "CenterY",
  "Radius", "RadiusX", "RadiusY", "StartAngle", "AngleRange", "RotationAngle",
  "RotationCenterX", "RotationCenterY", "RotationCenterPlacement",
]);
const radiusProperties = ["Radius", "RadiusX", "RadiusY"];

export function hasGeometryProperty(keys: readonly string[]): boolean {
  return keys.some((key) => geometryProperties.has(key));
}

function size(value: unknown): number | undefined {
  const parsed = numberValue(value);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

function pointBounds(points: readonly RenderPoint[], origin: RenderPoint): RenderBox {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    minX = Math.min(minX, point.x);
    maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
  }
  return { x: origin.x + minX, y: origin.y + minY, width: maxX - minX, height: maxY - minY };
}

function rotation(props: RenderProperties, box: RenderBox): RenderTransform | undefined {
  const angle = props.take("RotationAngle", numberValue, 0);
  if (angle % 360 === 0) return undefined;
  const pivotX = props.take("RotationCenterX", numberValue, 0);
  const pivotY = props.take("RotationCenterY", numberValue, 0);
  const placement = props.take("RotationCenterPlacement", parsePivotPlacement, "center");
  if (placement === "container") return { angle, pivotX: pivotX - box.x, pivotY: pivotY - box.y };

  const { width, height } = box;
  const offsetX = placement === "normalized" ? pivotX * width / 2 : pivotX;
  const offsetY = placement === "normalized" ? pivotY * height / 2 : pivotY;
  return { angle, pivotX: width / 2 + offsetX, pivotY: height / 2 + offsetY };
}

function segmentPoints(props: RenderProperties, kind: RenderKind): readonly RenderPoint[] | undefined {
  switch (kind) {
    case "line":
      return [
        { x: props.take("X1", numberValue, 0), y: props.take("Y1", numberValue, 0) },
        { x: props.take("X2", numberValue, 0), y: props.take("Y2", numberValue, 0) },
      ];
    case "polygon":
    case "polyline":
      return props.take("Points", parsePoints, undefined);
    default:
      return undefined;
  }
}

function ellipseBox(props: RenderProperties, kind: RenderKind): RenderBox | undefined {
  if (!ellipseKinds.has(kind)) return undefined;
  const { raw, overrides, effective, provenance, resetProperties } = props;
  const hasRadii = radiusProperties.some((key) =>
    Object.hasOwn(overrides, key) || Object.hasOwn(raw, key) || effective[key] !== undefined);
  if (!hasRadii) return undefined;
  if (radiusProperties.some((key) => Object.hasOwn(overrides, key) || resetProperties?.has(key))) {
    for (const derived of ["RadiusX", "RadiusY", "CenterX", "CenterY"]) {
      if (provenance[derived] !== "fallback") continue;
      delete effective[derived];
      delete provenance[derived];
    }
  }
  const radius = props.take("Radius", size, undefined);
  const radiusX = props.take("RadiusX", size, radius);
  const radiusY = props.take("RadiusY", size, radius);
  if (radiusX === undefined || radiusY === undefined || radiusX === 0 || radiusY === 0) {
    return undefined;
  }

  const centerX = props.take("CenterX", numberValue, radiusX);
  const centerY = props.take("CenterY", numberValue, radiusY);
  return { x: centerX - radiusX, y: centerY - radiusY, width: 2 * radiusX, height: 2 * radiusY };
}

export function normalizeGeometry(props: RenderProperties, kind: RenderKind, projected?: RenderBox): Geometry {
  const ellipse = ellipseBox(props, kind);
  const origin = ellipse ?? {
    x: props.take("Left", numberValue, projected?.x ?? 0),
    y: props.take("Top", numberValue, projected?.y ?? 0),
  };
  const points = segmentPoints(props, kind);
  const bounds = points && points.length > 0 ? pointBounds(points, origin) : undefined;
  const defaultWidth = kind === "line" ? 0 : kind === "group" ? 1 : 32;
  const defaultHeight = kind === "line" ? 0 : kind === "group" ? 1 : 20;
  const box = ellipse ?? bounds ?? {
    ...origin,
    width: props.take("Width", size, projected?.width ?? defaultWidth),
    height: props.take("Height", size, projected?.height ?? defaultHeight),
  };
  if (kind === "polygon" && (!points || points.length < 3) ||
    kind === "polyline" && (!points || points.length < 2)) {
    props.diagnostics.push({ code: "missing-points", property: "Points", message: "There are too few points to draw this shape." });
  }
  if (kind !== "group" && kind !== "line" && kind !== "polyline" && kind !== "polygon" &&
    !ellipse && !projected && props.provenance.Width === "fallback" && props.provenance.Height === "fallback") {
    props.diagnostics.push({ code: "missing-geometry", message: "The item has no exported dimensions." });
  }
  const transform = rotation(props, box);
  const localPoints = points?.map((point) => ({
    x: point.x + origin.x - box.x, y: point.y + origin.y - box.y,
  }));
  const geometry: Geometry = {
    box, ...(localPoints ? { points: localPoints } : {}), ...(transform ? { transform } : {}),
  };
  if (arcKinds.has(kind)) {
    const startAngle = props.take("StartAngle", numberValue, 0);
    const angleRange = props.read("AngleRange", (value) => {
      const degrees = numberValue(value);
      return degrees === undefined ? undefined : Math.max(-360, Math.min(360, degrees));
    }, defaultAngleRange(kind));
    geometry.arc = { startAngle, angleRange };
  }
  return geometry;
}

/** Runtime item coordinates describe the normalized bounding box, including point and radius shapes. */
export function applyScriptGeometry(props: RenderProperties, item: RenderItem): Geometry {
  const { box: atRest } = item;
  const boxValue = (property: string, value: number, parse: typeof numberValue) =>
    Object.hasOwn(props.overrides, property) ? props.take(property, parse, value) : value;
  const box = {
    x: boxValue("Left", atRest.x, numberValue),
    y: boxValue("Top", atRest.y, numberValue),
    width: boxValue("Width", atRest.width, size),
    height: boxValue("Height", atRest.height, size),
  };
  const transform = rotation(props, box);
  const scaleX = atRest.width > 0 && box.width !== atRest.width;
  const scaleY = atRest.height > 0 && box.height !== atRest.height;
  const points = scaleX || scaleY ? item.points?.map(({ x, y }) => ({
    x: scaleX ? x / atRest.width * box.width : x,
    y: scaleY ? y / atRest.height * box.height : y,
  })) : item.points;
  return {
    box,
    ...(points && { points }),
    ...(item.arc && { arc: item.arc }),
    ...(transform && { transform }),
  };
}
