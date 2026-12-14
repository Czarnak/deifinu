import { memo, useId, type SVGProps } from "react";
import type { RenderItem } from "../normalize";
import { lineStrokeCap } from "../normalize/values";
import { arcPoint, lineEnds } from "./lineEnds";

type ShapePaint = Pick<SVGProps<SVGElement>, "fill" | "stroke" | "strokeWidth" | "strokeDasharray" | "strokeLinecap">;

export function ellipticalPath(
  width: number, height: number, startAngle: number, angleRange: number, closed: boolean,
): string {
  const rx = width / 2;
  const ry = height / 2;
  const start = arcPoint(rx, ry, startAngle);
  const first = `M ${start.x} ${start.y}`;
  if (rx === 0 || ry === 0 || angleRange === 0) return first;

  const sweep = angleRange > 0 ? 1 : 0;
  const command = (angle: number, large: boolean) => {
    const point = arcPoint(rx, ry, angle);
    return `A ${rx} ${ry} 0 ${Number(large)} ${sweep} ${point.x} ${point.y}`;
  };
  if (Math.abs(angleRange) >= 360) {
    const middle = startAngle + 180 * Math.sign(angleRange);
    return `${first} ${command(middle, false)} ${command(startAngle, false)}${closed ? " Z" : ""}`;
  }
  const path = `${first} ${command(startAngle + angleRange, Math.abs(angleRange) > 180)}`;
  return closed ? `${path} L ${rx} ${ry} Z` : path;
}

function Paint({ id, style }: { id: string; style: RenderItem["style"] }) {
  const { fill, fillPattern, alternateFill, tertiaryFill } = style;
  if (fillPattern.startsWith("gradient-")) {
    const direction = fillPattern.replace("gradient-", "").replace("-tricolor", "");
    const [x1, y1, x2, y2] = direction === "vertical" ? [0, 0, 0, 1]
      : direction === "forward-diagonal" ? [0, 1, 1, 0]
      : direction === "backward-diagonal" ? [0, 0, 1, 1] : [0, 0, 1, 0];
    return (
      <linearGradient id={id} x1={x1} y1={y1} x2={x2} y2={y2}>
        <stop offset={0} stopColor={fill} />
        {fillPattern.endsWith("-tricolor") && <stop offset={0.5} stopColor={alternateFill} />}
        <stop offset={1} stopColor={fillPattern.endsWith("-tricolor") ? tertiaryFill : alternateFill} />
      </linearGradient>
    );
  }

  const down = "M 0 0 L 6 6 M 0 6 L 0.5 6.5 M 6 0 L 6.5 0.5";
  const up = "M 0 6 L 6 0 M 0 0 L 0.5 -0.5 M 6 6 L 6.5 5.5";
  const paths: Readonly<Record<string, string>> = {
    horizontal: "M 0 3 H 6",
    vertical: "M 3 0 V 6",
    cross: "M 0 3 H 6 M 3 0 V 6",
    "forward-diagonal": up,
    "backward-diagonal": down,
    "diagonal-cross": `${up} ${down}`,
  };
  return (
    <pattern id={id} width={6} height={6} patternUnits="userSpaceOnUse">
      <rect width={6} height={6} fill={fill} />
      <path d={paths[fillPattern]} stroke={alternateFill} strokeWidth={1} />
    </pattern>
  );
}

function ShapeBody({ item, paint }: { item: RenderItem; paint: ShapePaint }) {
  const { width, height } = item.box;
  switch (item.kind) {
    case "line": {
      const [start, end] = item.points ?? [];
      return (
        <line {...paint} x1={start?.x ?? 0} y1={start?.y ?? 0} x2={end?.x ?? width} y2={end?.y ?? height} />
      );
    }
    case "polyline":
    case "polygon": {
      const points = item.points?.map(({ x, y }) => `${x},${y}`).join(" ");
      return item.kind === "polyline" ? <polyline {...paint} points={points} /> : <polygon {...paint} points={points} />;
    }
    case "circle":
    case "ellipse":
      return <ellipse {...paint} rx={width / 2} ry={height / 2} cx={width / 2} cy={height / 2} />;
    case "circular-arc":
    case "elliptical-arc":
    case "circular-segment":
    case "elliptical-segment": {
      const closed = item.kind.endsWith("-segment");
      const { startAngle, angleRange } = item.arc ?? { startAngle: 0, angleRange: 90 };
      return <path {...paint} d={ellipticalPath(width, height, startAngle, angleRange, closed)} />;
    }
    default: {
      // The visible border stays within HMI rectangle bounds.
      const inset = Math.min(width, height, item.style.strokeWidth) / 2;
      return (
        <rect
          {...paint}
          x={inset}
          y={inset}
          width={width - inset * 2}
          height={height - inset * 2}
          rx={item.style.radius}
        />
      );
    }
  }
}

/** Shape content is independent of the selected language. */
export const ScreenShape = memo(function ScreenShape({ item }: { item: RenderItem }) {
  const id = useId();
  const { fill, fillPattern, stroke, strokeWidth, dash, alternateStroke } = item.style;
  const open = item.kind === "line" || item.kind === "polyline" || item.kind.endsWith("-arc");
  const painted = !open && fillPattern !== "solid" && fillPattern !== "transparent";
  const paint: ShapePaint = {
    fill: open || fillPattern === "transparent" ? "none" : painted ? `url(#${id})` : fill,
    stroke: strokeWidth > 0 ? stroke : "none",
    strokeWidth,
    strokeDasharray: dash.length ? dash.join(" ") : undefined,
    strokeLinecap: open ? lineStrokeCap(item.style) : undefined,
  };
  const [firstMark, firstGap, ...remaining] = dash;
  const alternatePaint = open && alternateStroke !== undefined && firstMark !== undefined && firstGap !== undefined
    ? { ...paint, stroke: alternateStroke, strokeDasharray: [0, firstGap, ...remaining, firstMark, 0].join(" ") }
    : undefined;
  const ends = lineEnds(item);
  return (
    <svg
      className="render-shape"
      width={Math.max(item.box.width, 1)}
      height={Math.max(item.box.height, 1)}
      aria-hidden="true"
    >
      {painted && <defs><Paint id={id} style={item.style} /></defs>}
      {alternatePaint && <ShapeBody item={item} paint={alternatePaint} />}
      <ShapeBody item={item} paint={paint} />
      {ends?.start && <path d={ends.start} fill={stroke} fillRule="evenodd" />}
      {ends?.end && <path d={ends.end} fill={stroke} fillRule="evenodd" />}
    </svg>
  );
});
